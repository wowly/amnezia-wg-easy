'use strict';

const { LANG, MAX_AGE } = require('../config');
const messages = require('../www/js/i18n');

const language = Object.hasOwn(messages, LANG) ? LANG : 'en';
const labels = { ...messages.en, ...messages[language] };

// This page must work without any of the admin UI's assets or scripts.
module.exports = (failed) => `<!DOCTYPE html>
<html lang="${language}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${labels.signIn}</title>
  <link rel="icon" href="data:,">
  <style>
    :root { color-scheme: light dark; font: 16px system-ui, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f5f6f8; color: #202735; }
    form { width: min(18rem, 76vw); padding: 2rem; background: white; border-radius: 1rem; box-shadow: 0 4px 24px #17243810; }
    h1 { font-size: 1.5rem; margin: 0 0 1.5rem; }
    label { display: flex; align-items: center; gap: .5rem; font-size: .9rem; }
    input, button { margin: 0; accent-color: #3156bc; font: inherit; }
    input[type=password], button { box-sizing: border-box; width: 100%; padding: .7rem; border-radius: .5rem; }
    input[type=password] { margin: .4rem 0 1rem; border: 1px solid #939baa; }
    button { margin-top: 1rem; border: none; background: #3156bc; color: white; cursor: pointer; }
    button:hover { background: #25459d; }
    p { color: #b42318; font-size: .9rem; }
    @media (prefers-color-scheme: dark) {
      body { background: #16191f; color: #f5f6f8; }
      form { background: #232832; }
      p { color: #ffa49d; }
    }
  </style>
</head>
<body>
  <form method="post" action="./">
    <h1>${labels.signIn}</h1>
    <label for="password">${labels.password}</label>
    <input id="password" type="password" name="password" autocomplete="current-password" required autofocus>
    ${failed ? `<p role="alert">${labels.incorrectPassword}</p>` : ''}
    ${MAX_AGE > 0 ? `<label title="${labels.titleRememberMe}"><input type="checkbox" name="remember">${labels.rememberMe}</label>` : ''}
    <button type="submit">${labels.signIn}</button>
  </form>
</body>
</html>`;
