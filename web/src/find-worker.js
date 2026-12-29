import {createFindOperation} from './find-operation.js';

let operation;
self.onmessage = ({data}) => {
  try {
    if (data.type === 'start') operation = createFindOperation(data);
    const {done,value} = operation.next(data.text);
    if (!done) self.postMessage(value);
    else {
      const transfer = [value.pairs, value.checkpoints].filter(Boolean).map(array => array.buffer);
      self.postMessage({type:'done', ...value}, transfer);
    }
  } catch (error) {
    self.postMessage({type:'error', message:error.message});
  }
};
