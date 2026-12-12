/* 在页面显示前先定好深浅色，避免闪一下。 */
(function () {
  try {
    var theme = localStorage.getItem("theme");
    if (theme !== "dark" && theme !== "light") {
      theme = window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    }
    document.documentElement.dataset.theme = theme;
  } catch (e) {
    /* 存不了主题偏好时用默认的浅色 */
  }
})();
