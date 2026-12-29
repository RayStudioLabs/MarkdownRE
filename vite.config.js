import {defineConfig} from 'vite';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);

export default defineConfig({
  root:'web', base:'./',
  define:{PACKAGE_VERSION: JSON.stringify('3.2.2')},
  // The browser entry decodes entities with document.createElement. The
  // package's default/worker entry uses the same HTML entities without a DOM.
  resolve:{alias:{'decode-named-character-reference':require.resolve('decode-named-character-reference')}},
  build:{outDir:'../web-dist', emptyOutDir:true, target:'safari16'}
});
