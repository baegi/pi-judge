// @ts-check
// .github/workflows/release.yml derives the next version from these types; a
// free-form message touching the published surface still ships as a patch, but
// a typed one (feat/fix/breaking) is what drives the version up properly.
export default { extends: ["@commitlint/config-conventional"] };
