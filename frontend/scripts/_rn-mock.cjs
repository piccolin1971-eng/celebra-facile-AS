const Module = require("module");
const orig = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === "react" || id === "react/jsx-runtime" || id === "react/jsx-dev-runtime") {
    const React = {
      createElement: () => null,
      Fragment: "frag",
      useState: (v) => [v, () => {}],
      useMemo: (fn) => fn(),
      useRef: (v) => ({ current: v }),
      useEffect: () => {},
      useCallback: (fn) => fn,
    };
    return { ...React, default: React };
  }
  if (id === "react-native") {
    return {
      Text: () => null,
      View: () => null,
      StyleSheet: { create: (s) => s, flatten: (s) => s },
      Platform: { OS: "web" },
    };
  }
  if (id === "@react-native-async-storage/async-storage") {
    return { default: { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} } };
  }
  return orig.apply(this, arguments);
};
