// Single import point for every transport-module model.
module.exports = {
  ...require("./catalog"),
  ...require("./people"),
  ...require("./fleet"),
  ...require("./orders"),
  ...require("./delivery"),
  ...require("./returns"),
  ...require("./finance"),
  ...require("./system"),
};
