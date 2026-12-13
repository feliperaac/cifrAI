import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { applyTheme, useThemeStore } from '../theme/themeStore';
import '../styles.css';
import './admin.css';
import AdminApp from './AdminApp';

// 2a entrada do Vite (ADR-0007): sem service worker, sem sync, sem script inline (CSP estrita do host admin).
applyTheme(useThemeStore.getState().mode);

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <BrowserRouter basename="/admin">
        <AdminApp />
      </BrowserRouter>
    </StrictMode>,
  );
}
