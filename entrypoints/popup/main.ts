import { createApp } from 'vue';
import 'element-plus/es/components/message/style/css';
import './style.css';
import App from './App.vue';

// 弹窗按需加载模板中使用的 Element Plus 组件和消息样式。
createApp(App).mount('#app');
