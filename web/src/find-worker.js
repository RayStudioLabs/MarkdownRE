import {createFindOperation} from './find-replace.js';

let scan;
self.onmessage = ({data}) => {
  scan ||= createFindOperation(data);
  const result = scan(data);
  self.postMessage(result, result.matches ? [result.matches.buffer] : []);
};
