import {atom} from './find-pattern.js';

// Disk-backed fallback for expressions without a safe native window. Each
// instruction sees a logical offset, never a string containing the match.
// The next pointer represents the rest of an alternative, in matching order
// (right to left in a lookbehind). Positive assertions are atomic.
function choices(node, next, dir) {
  const branches = node.alternatives.map(({elements}) => {
    let head = next;
    for (let i = 0; i < elements.length; i++) {
      head = compile(elements[dir === 1 ? elements.length - i - 1 : i], head, dir);
    }
    return head;
  });
  return branches.length === 1 ? branches[0] : {op:'choice', branches};
}

// Repeating a scalar or a fixed sequence needs one backtrack cursor,
// regardless of how many pages the repetition consumes.
function fixedUnit(node, dir) {
  if (atom(node)) return [node.test];
  if (!node.alternatives) return null;
  if (node.alternatives.every(a => a.elements.length === 1 && atom(a.elements[0]))) {
    return [new RegExp(node.raw, node.flags)];
  }
  const elements = node.alternatives[0].elements;
  if (node.alternatives.length !== 1 || !elements.length || !elements.every(atom)) return null;
  const tests = elements.map(n => n.test);
  return dir === 1 ? tests : tests.reverse();
}

function compile(node, next, dir) {
  if (atom(node)) return {op:'atom', test:node.test, next};
  if (node.type === 'Group') return choices(node, next, dir);
  if (node.type === 'CapturingGroup') {
    const id = node.id;
    return {op:'open', id, next:choices(node, {op:'close', id, next}, dir)};
  }
  if (node.type === 'Backreference') {
    return {op:'reference', ids:node.groups.map(g => g.id), ignoreCase:node.flags.includes('i'), next};
  }
  if (node.type === 'Assertion') {
    if (node.alternatives) {
      const direction = node.kind === 'lookbehind' ? -1 : 1;
      return {op:'assert', direction, body:choices(node, null, direction), negate:node.negate, next};
    }
    return {op:'boundary', node, next};
  }
  const tests = fixedUnit(node.element, dir);
  if (tests) return {op:'unit', tests, node, next};
  const loop = {op:'repeat', node, next, again:true};
  loop.body = compile(node.element, loop, dir);
  return {...loop, again:false};
}

const span = (a,b) => a < b ? [a,b] : [b,a];
const newline = /[\r\n\u2028\u2029]/;
function* boundary(reader, pos, node) {
  if (node.kind === 'start') return pos === 0 || node.flags.includes('m') && newline.test(yield* reader.character(pos, -1));
  if (node.kind === 'end') return pos === reader.length || node.flags.includes('m') && newline.test(yield* reader.character(pos));
  const word = node.flags.includes('i') ? /\w/iu : /\w/u;
  const left = word.test(yield* reader.character(pos, -1));
  const right = word.test(yield* reader.character(pos));
  return (left !== right) !== node.negate;
}

function* reference(reader, op, state, dir) {
  const capture = op.ids.map(id => state.groups[id]).find(Array.isArray);
  if (!capture) return true;
  const [start,end] = capture;
  let at = dir === 1 ? start : end;
  while (at !== (dir === 1 ? end : start)) {
    const a = yield* reader.character(at, dir), b = yield* reader.character(state.pos, dir);
    if (!b || (a !== b && (!op.ignoreCase || !new RegExp('\\u{' + a.codePointAt(0).toString(16) + '}', 'iu').test(b)))) return false;
    at += a.length * dir;
    state.pos += b.length * dir;
  }
  return true;
}

function* unit(reader, tests, pos, dir, undo = false) {
  for (const test of tests) {
    const char = yield* reader.character(pos, dir);
    if (!char || (!undo && !test.test(char))) return -1;
    pos += dir * char.length;
  }
  return pos;
}

function* runUnit(reader, op, state, dir, stack) {
  const {node, tests} = op;
  const start = state.run?.start ?? state.pos;
  let count = state.run?.count ?? 0;
  if (state.run && node.greedy) {
    state.pos = yield* unit(reader, tests, state.pos, -dir, true);
    count--;
  } else {
    const required = state.run ? count + 1 : node.min;
    while (count < (node.greedy ? node.max : required)) {
      const end = yield* unit(reader, tests, state.pos, dir);
      if (end < 0) break;
      state.pos = end;
      count++;
    }
    if (count < required) return false;
  }
  if (node.greedy ? count > node.min : count < node.max) {
    stack.push({...state, pc:op, run:{start,count}});
  }
  state.run = null;
  if (count && node.element.id) {
    const last = yield* unit(reader, tests, state.pos, -dir, true);
    state.groups = state.groups.slice();
    state.groups[node.element.id] = span(last, state.pos);
  }
  return true;
}

// No recursion per repetition. Alternatives retain only cursors and
// copy-on-write capture ranges. Bound genuinely ambiguous backtracking and
// report it to the user instead of returning an incomplete result set.
function* execute(reader, pc, pos, groups, dir, budget) {
  const stack = [];
  let state = {pc, pos, groups, repeat:null, run:null};
  while (state?.pc) {
    if (--budget.left < 0 || stack.length > budget.stack) throw new Error('Pattern too complex');
    const op = state.pc, before = state.pos;
    state.pc = op.next;
    let ok = true;
    switch (op.op) {
      case 'choice':
        for (let i = op.branches.length - 1; i > 0; i--) stack.push({...state, pc:op.branches[i]});
        state.pc = op.branches[0];
        break;
      case 'atom': {
        const char = yield* reader.character(state.pos, dir);
        ok = !!char && op.test.test(char);
        state.pos += char.length * dir;
        break;
      }
      case 'open':
      case 'close': {
        state.groups = state.groups.slice();
        state.groups[op.id] = op.op === 'open' ? state.pos : span(state.groups[op.id], state.pos);
        break;
      }
      case 'boundary':
        ok = yield* boundary(reader, state.pos, op.node);
        break;
      case 'reference':
        ok = yield* reference(reader, op, state, dir);
        break;
      case 'assert': {
        const result = yield* execute(reader, op.body, state.pos, state.groups, op.direction, budget);
        ok = !!result !== op.negate;
        if (ok && result) state.groups = result.groups;
        break;
      }
      case 'unit':
        ok = yield* runUnit(reader, op, state, dir, stack);
        break;
      case 'repeat': {
        const {node} = op;
        const count = op.again ? state.repeat.count : 0;
        if (count > node.min && state.repeat.pos === state.pos) { ok = false; break; }
        if (op.again) state.repeat = state.repeat.parent;
        if (count === node.max) break;
        const repeat = {pos:state.pos, count:count + 1, parent:state.repeat};
        const take = {...state, pc:op.body, repeat};
        if (node.first < node.after) take.groups = state.groups.slice().fill(undefined, node.first, node.after);
        if (count < node.min) state = take;
        else if (node.greedy) { stack.push(state); state = take; }
        else stack.push(take);
        break;
      }
    }
    // A single greedy instruction or backreference can cross many pages.
    // Charge its traversal too, including failed attempts that backtrack.
    budget.left -= Math.abs(state.pos - before);
    if (!ok) state = stack.pop();
  }
  return state;
}

function prefix(root) {
  if (root.alternatives.length !== 1) return null;
  let first = root.alternatives[0].elements.find(n => n.type !== 'Assertion');
  if (first?.type === 'Quantifier' && first.min) first = first.element;
  if (first && atom(first)) return new RegExp(first.raw, first.flags + 'g');
  return null;
}

export function streamingMatcher(reader, plan) {
  const head = choices(plan.root, null, 1), candidate = prefix(plan.root);
  const groups = new Array(plan.groups + 1);
  const budget = {left:2 ** 20 + reader.length * 128, stack:Math.floor(524288 / (groups.length + 8))};
  return function* scan(start, through, emit) {
    let pos = start;
    while (pos <= through) {
      if (candidate) {
        const page = yield* reader.page(pos);
        if (!page) return pos + 1;
        candidate.lastIndex = pos - page.start;
        const next = candidate.exec(page.text);
        if (!next) { pos = page.end; continue; }
        pos = page.start + next.index;
        if (pos > through) break;
      }
      const result = yield* execute(reader, head, pos, groups, 1, budget);
      if (result) {
        const match = result.groups === groups ? groups.slice() : result.groups;
        match[0] = [pos, result.pos];
        if (plan.names.size) {
          match.groups = Object.create(null);
          for (const [name, ids] of plan.names) match.groups[name] = ids.map(id => match[id]).find(Array.isArray);
        }
        if (yield* emit(pos, result.pos, match)) return Infinity;
        if (result.pos > pos) { pos = result.pos; continue; }
      }
      const char = yield* reader.character(pos);
      pos += char.length || 1;
    }
    return pos;
  };
}
