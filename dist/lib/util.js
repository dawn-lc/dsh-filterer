function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
export {
  errorMessage,
  isPlainObject
};
//# sourceMappingURL=util.js.map
