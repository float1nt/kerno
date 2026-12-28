import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@blocknote/core/fonts/inter.css';
import { App } from './App';
import './index.css';
import './styles/agent.css';
import './styles/workspace-nav.css';
import './styles/rich-blocks.css';
import './styles/print.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
