import {RegExpParser} from '@eslint-community/regexpp';

export const atom = node => node.type === 'Character' || node.type === 'CharacterSet' || node.type === 'CharacterClass';

function flagsFor(group, flags) {
  if (!group.modifiers) return flags;
  const {add, remove} = group.modifiers;
  for (const [key, flag] of [['ignoreCase','i'], ['multiline','m'], ['dotAll','s']]) {
    if (add[key] && !flags.includes(flag)) flags += flag;
    if (remove?.[key]) flags = flags.replace(flag, '');
  }
  return flags;
}

// Upper bound on *all* text an attempt can inspect, in either direction.
// Include failed alternatives, nested assertions and one scalar for a
// boundary. An unbounded/cyclic expression never receives a guessed overlap.
function context(node) {
  if (node.context !== undefined) return node.context;
  node.context = Infinity;
  if (node.alternatives) {
    node.context = node.alternatives.reduce((n, alt) => Math.max(n, context(alt)), 0);
  } else if (node.type === 'Alternative') {
    node.context = node.elements.reduce((n, element) => n + context(element), 0);
  } else if (node.type === 'Quantifier') {
    node.context = !node.max ? 0 : !Number.isFinite(node.max) ? Infinity : node.max * context(node.element);
  } else if (node.type === 'Backreference') {
    node.context = node.groups.reduce((n, group) => Math.max(n, context(group)), 0);
  } else {
    node.context = 2;
  }
  return node.context;
}

export function analyze(pattern, width, blockSize) {
  // Literals have no assertions or captures. Count even possible case-folds
  // conservatively without constructing one AST node per literal character.
  if (width && width <= blockSize / 2) return {context:2 * width};
  const root = new RegExpParser().parsePattern(pattern.source, 0, pattern.source.length, {unicode:true});
  let groups = 0, lineSafe = true;
  const names = new Map();
  function visit(node, flags) {
    node.flags = flagsFor(node, flags);
    node.first = groups + 1;
    if (node.type === 'CapturingGroup') {
      node.id = ++groups;
      if (node.name) names.set(node.name, [...(names.get(node.name) ?? []), groups]);
    }
    if (node.alternatives) {
      for (const alternative of node.alternatives) {
        for (const element of alternative.elements) visit(element, node.flags);
      }
    } else if (atom(node)) {
      node.test = new RegExp(node.raw, node.flags);
      if (node.test.test('\n')) lineSafe = false;
    } else if (node.type === 'Quantifier') {
      visit(node.element, node.flags);
    } else if (node.type === 'Backreference') {
      node.groups = node.ambiguous ? node.resolved : [node.resolved];
    } else if (node.type === 'Assertion') {
      if (node.kind !== 'word' && !node.flags.includes('m')) lineSafe = false;
    } else throw new Error('Unsupported regular expression');
    node.after = groups + 1;
  }
  visit(root, pattern.flags.replace('g',''));
  return {root, groups, names, lineSafe, context:context(root)};
}
