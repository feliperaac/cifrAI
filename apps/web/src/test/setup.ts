import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach } from 'vitest';
import { configureProgress } from '../progress/progressStore';
import { configureSyncRuntime } from '../sync/runtime';
import { createMemoryStorage } from '../sync/storage';

// Cada teste começa sem XP: armazenamento em memória novo, sem tocar IndexedDB nem rede.
beforeEach(() => {
  const { storage } = configureSyncRuntime({ storage: createMemoryStorage() });
  configureProgress({ storage });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  delete document.documentElement.dataset.theme;
});
