import { lazy, Suspense } from 'react';
import { TunerScreen } from '../tuner/TunerScreen';

// `import.meta.env.DEV` vira `false` no build: o ramo e o módulo de demo saem do bundle.
const DemoTuner = import.meta.env.DEV ? lazy(() => import('../tuner/demo/DemoTuner')) : null;

export default function TunerPage() {
  if (DemoTuner !== null && new URLSearchParams(window.location.search).has('demo')) {
    return (
      <Suspense fallback={null}>
        <DemoTuner />
      </Suspense>
    );
  }
  return <TunerScreen />;
}
