import { defineConfig } from "wxt";

import AutoImport from "unplugin-auto-import/vite";
import Components from "unplugin-vue-components/vite";
import { ElementPlusResolver } from "unplugin-vue-components/resolvers";
// See https://wxt.dev/api/reference/wxt/interfaces/inlineconfig.html
export default defineConfig({
  modules: ["@wxt-dev/module-vue"],
  manifest: {
    name: "本地配置同步",
    description: "在两个网站之间手动或自动同步指定的 localStorage 键。",
    permissions: ["storage", "scripting", "webNavigation"],
    optional_host_permissions: ["http://*/*", "https://*/*"],
  },
  // WXT 会在生成 manifest 时创建 options_ui，这里将其改为独立标签页打开。
  hooks: {
    'build:manifestGenerated': (_wxt, manifest) => {
      if (manifest.options_ui) manifest.options_ui.open_in_tab = true;
    },
  },

  vite: () => {
    return {
      plugins: [
        AutoImport({
          resolvers: [ElementPlusResolver({ importStyle: "css", directives: true })],
        }),
        Components({
          resolvers: [ElementPlusResolver({ importStyle: "css", directives: true })],
        }),
      ],
    };
  },
});
