import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  // 相対パスで書き出して、どのフォルダに置いても動くようにする
  base: './',
  plugins: [react()],
  build: {
    // photon（index.html）と photon3D（3d.html）の 2 つのページ
    rollupOptions: {
      input: {
        main: 'index.html',
        space: '3d.html',
      },
    },
  },
});
