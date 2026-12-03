import '@shell/styles.css';
import './inkbar.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Shell } from '@shell';
import { InkBar } from './InkBar';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Shell title="InkBar" tagline="True PDF redaction in your browser">
      <InkBar />
    </Shell>
  </StrictMode>,
);
