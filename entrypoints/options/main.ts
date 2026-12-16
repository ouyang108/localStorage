import { createApp } from 'vue';
import 'element-plus/es/components/message/style/css';
import 'element-plus/es/components/message-box/style/css';
import './style.css';
import App from './App.vue';

// 设置页按需加载模板中使用的 Element Plus 组件和提示样式。
createApp(App).mount('#app');
