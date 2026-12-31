import firebaseRulesPlugin from '@firebase/eslint-plugin-security-rules';

export default [
  {
    ignores: ['dist/**/*', 'node_modules/**/*', 'data/**/*', 'worker/**/*'],
  },
  firebaseRulesPlugin.configs['flat/recommended'],
];
