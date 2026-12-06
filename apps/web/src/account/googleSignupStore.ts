import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';

export interface GoogleSignup {
  signupToken: string;
  profile: { email: string; displayName: string | null };
}

interface GoogleSignupState {
  signup: GoogleSignup | null;
}

/**
 * `signupToken` e perfil do Google ficam SÓ em memória (ADR-0006): nunca em localStorage/IndexedDB nem na
 * URL. Recarregar a página descarta tudo e o fluxo recomeça no botão do Google (o token vale 10 min).
 */
export const googleSignupStore = createStore<GoogleSignupState>()(() => ({ signup: null }));

export const setGoogleSignup = (signup: GoogleSignup): void =>
  googleSignupStore.setState({ signup });
export const clearGoogleSignup = (): void => googleSignupStore.setState({ signup: null });
export const useGoogleSignup = (): GoogleSignup | null =>
  useStore(googleSignupStore, (s) => s.signup);
