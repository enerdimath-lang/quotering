import '@quotering/ui/styles.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { App } from './App';
import { ErrorBoundary } from './lib/ErrorBoundary';
import { createQueryClient } from './lib/queryClient';

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root element');

createRoot(root).render(
  <StrictMode>
    <ErrorBoundary>
      <BrowserRouter>
        <App queryClient={createQueryClient()} />
      </BrowserRouter>
    </ErrorBoundary>
  </StrictMode>,
);
