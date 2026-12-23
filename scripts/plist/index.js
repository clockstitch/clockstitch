// plist before 5.0.1 has a high-severity advisory (GHSA-rwwr-mcmf-whxp), but
// @electron/packager and @electron/universal still import the default export
// that plist 5 removed. Delete this folder and the override in package.json
// once both depend on plist 5.
export * from 'plist-5';
export * as default from 'plist-5';
