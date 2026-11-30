'use strict';
// Names only: at least three characters and no filler words, so a reader new to the code
// understands each name without reading its assignment. The hooks need no other rule here.
module.exports = [
  {
    files: ['**/*.js'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'commonjs' },
    rules: {
      'id-length': ['error', { min: 3 }],
      'id-denylist': ['error', 'tmp', 'temp', 'buf', 'cfg', 'ctx', 'res', 'ret', 'val', 'obj', 'arg', 'foo', 'bar', 'baz',
        'stuff', 'thing', 'dummy', 'data2', 'xxx'],
    },
  },
];
