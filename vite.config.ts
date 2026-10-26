import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  // 相対パスで書き出して、どのフォルダに置いても動くようにする
  base: './',
  plugins: [react()],
});
