module.exports = function (source) {
  const done = this.async();
  import('./mutator-loader.mjs')
    .then(({ mutate }) => mutate(source, this.resourcePath))
    .then(result => done(null, result), done);
};
