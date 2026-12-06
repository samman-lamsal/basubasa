import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ApiError } from './api/client';
import { AuthProvider } from './auth/AuthContext';
import App from './App';
import './styles.css';
import { initI18n } from './i18n';

// Conservative fetching: the API allows 300 requests / 15 min per client IP, so no refetch-on-focus storms and
// no retries on 4xx (only transient network errors / 5xx get one retry).
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000, refetchOnWindowFocus: false,
      retry: (n, e) => n < 1 && !(e instanceof ApiError && e.status < 500),
    },
    mutations: { retry: false },
  },
});

// Load the visitor's language first (English needs nothing), then render.
initI18n().finally(() => createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <AuthProvider><App /></AuthProvider>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
));
