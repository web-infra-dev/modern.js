const { createElement } = require('react');
const { strAdd } = require('@source-code-build/utils');

exports.Card = ({ title, content }) =>
  createElement(
    'div',
    null,
    createElement('h2', null, `Card-Comp Title: ${title}`),
    createElement('article', null, strAdd('Prebuilt Content:', content)),
  );
