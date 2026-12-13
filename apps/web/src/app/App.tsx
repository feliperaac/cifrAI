import { lazy, Suspense } from 'react';
import { Route, Routes } from 'react-router-dom';
import { AppLayout } from '../components/AppLayout';
import LessonPage from '../pages/LessonPage';
import NotFoundPage from '../pages/NotFoundPage';
import PathPage from '../pages/PathPage';
import ProfilePage from '../pages/ProfilePage';
import TunerPage from '../pages/TunerPage';

// Telas de conta em chunk próprio: o carregamento do script do Google nunca roda fora delas.
const AuthPage = lazy(() => import('../account/AuthPage').then((m) => ({ default: m.AuthPage })));
const GoogleCompletePage = lazy(() =>
  import('../account/GoogleCompletePage').then((m) => ({ default: m.GoogleCompletePage })),
);

const DeletionScheduledPage = lazy(() =>
  import('../account/DeletionScheduledPage').then((m) => ({ default: m.DeletionScheduledPage })),
);

// Só existe em dev: o import dinâmico sai do bundle de produção (import.meta.env.DEV vira false).
const ChordGalleryPage = import.meta.env.DEV
  ? lazy(() => import('../pages/dev/ChordGalleryPage'))
  : null;
const AudioLabPage = import.meta.env.DEV ? lazy(() => import('../pages/dev/AudioLabPage')) : null;

export function App() {
  return (
    <Routes>
      <Route path="licao/:lessonId" element={<LessonPage />} />
      <Route element={<AppLayout />}>
        <Route index element={<PathPage />} />
        <Route path="afinador" element={<TunerPage />} />
        <Route path="perfil" element={<ProfilePage />} />
        <Route
          path="entrar"
          element={
            <Suspense fallback={null}>
              <AuthPage flow="login" />
            </Suspense>
          }
        />
        <Route
          path="cadastro"
          element={
            <Suspense fallback={null}>
              <AuthPage flow="register" />
            </Suspense>
          }
        />
        <Route
          path="conta/exclusao-agendada"
          element={
            <Suspense fallback={null}>
              <DeletionScheduledPage />
            </Suspense>
          }
        />
        <Route
          path="cadastro/google"
          element={
            <Suspense fallback={null}>
              <GoogleCompletePage />
            </Suspense>
          }
        />
        {ChordGalleryPage !== null && (
          <Route
            path="dev/acordes"
            element={
              <Suspense fallback={null}>
                <ChordGalleryPage />
              </Suspense>
            }
          />
        )}
        {AudioLabPage !== null && (
          <Route
            path="dev/audio"
            element={
              <Suspense fallback={null}>
                <AudioLabPage />
              </Suspense>
            }
          />
        )}
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
