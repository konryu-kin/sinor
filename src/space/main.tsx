import { MathfieldElement } from 'mathlive';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { SpaceApp } from './SpaceApp';
import '../styles.css';
import './space.css';

// フォントは public/mathlive-fonts に置いてある（ネットに繋がなくても表示できる）
MathfieldElement.fontsDirectory = new URL(`${import.meta.env.BASE_URL}mathlive-fonts`, location.href).href;
MathfieldElement.soundsDirectory = null;

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SpaceApp />
  </StrictMode>,
);
