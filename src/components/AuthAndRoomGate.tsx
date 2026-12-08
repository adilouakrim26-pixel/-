import React, { useEffect, useRef, useState } from 'react';
import { BookOpen, Users, ArrowRight, Plus, LogIn, Loader2, ListChecks, Shield } from 'lucide-react';
import { signInWithPopup, type User } from 'firebase/auth';
import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  arrayUnion,
  serverTimestamp,
} from 'firebase/firestore';
import { auth, db, googleProvider, handleFirestoreError, OperationType } from '../lib/firebase';
import type { ThemeMode } from '../lib/theme';
import { PWAInstallButton } from './PWAInstallButton';
import { ThemeToggle } from './ThemeToggle';
import { DEFAULT_CAHIER_RULES } from '../constants/defaultRules';
import heroCahierDesk from '../assets/images/hero_cahier_desk_1796347571127.jpg';
import appLogo from '../assets/images/app_logo_cahier_1796723859847.jpg';
import type { StudyRoom } from '../types/cahier';

interface AuthAndRoomGateProps {
  user: User | null;
  authLoading: boolean;
  existingRooms: StudyRoom[];
  initialRoomCode?: string;
  themeMode: ThemeMode;
  isDark: boolean;
  onChangeThemeMode: (next: ThemeMode) => void;
  onSelectRoom: (roomId: string) => void;
  allowNewRooms?: boolean;
  onOpenAdmin?: () => void;
}

function generateRoomCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let suffix = '';
  for (let i = 0; i < 6; i++) {
    suffix += chars[Math.floor(Math.random() * chars.length)];
  }
  return `CAHIER-${suffix}`;
}

export const AuthAndRoomGate: React.FC<AuthAndRoomGateProps> = ({
  user,
  authLoading,
  existingRooms,
  initialRoomCode,
  themeMode,
  isDark,
  onChangeThemeMode,
  onSelectRoom,
  allowNewRooms = true,
  onOpenAdmin,
}) => {
  const [roomName, setRoomName] = useState('Notre Espace Révision');
  const [joinCode, setJoinCode] = useState(initialRoomCode || '');
  const [busy, setBusy] = useState(false);
  const [autoJoining, setAutoJoining] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [heroImgFailed, setHeroImgFailed] = useState(false);
  const autoJoinedRef = useRef(false);

  const upsertUserActiveRoom = async (currentUser: User, roomId: string) => {
    const userRef = doc(db, 'users', currentUser.uid);
    const snap = await getDoc(userRef);
    const safeName = (currentUser.displayName || 'Étudiant').slice(0, 120);
    const safeEmail = (currentUser.email || 'user@example.com').slice(0, 200);
    if (snap.exists()) {
      await updateDoc(userRef, {
        displayName: safeName,
        email: safeEmail,
        activeRoomId: roomId,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(userRef, {
        uid: currentUser.uid,
        displayName: safeName,
        email: safeEmail,
        activeRoomId: roomId,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  };

  const joinRoomByCode = async (currentUser: User, rawCode: string) => {
    const cleanCode = rawCode.replace(/\s+/g, '').toUpperCase();
    if (!/^[A-Z0-9_-]{3,32}$/.test(cleanCode)) {
      setErrorMsg('Code invalide. Exemple : CAHIER-AB12CD');
      return;
    }

    setBusy(true);
    setErrorMsg(null);
    const roomPath = `rooms/${cleanCode}`;

    try {
      const roomRef = doc(db, 'rooms', cleanCode);
      const snap = await getDoc(roomRef);
      if (!snap.exists()) {
        setErrorMsg("Aucun salon trouvé avec ce code. Vérifiez le lien d'invitation.");
        setBusy(false);
        return;
      }

      const data = snap.data() as StudyRoom;
      if (!data.memberUids.includes(currentUser.uid)) {
        if (data.memberUids.length >= 5) {
          setErrorMsg('Ce salon a atteint la limite de participants.');
          setBusy(false);
          return;
        }
        await updateDoc(roomRef, {
          memberUids: arrayUnion(currentUser.uid),
          updatedAt: serverTimestamp(),
        });
      }

      const memberRef = doc(db, 'rooms', cleanCode, 'members', currentUser.uid);
      const memberSnap = await getDoc(memberRef);
      if (!memberSnap.exists()) {
        await setDoc(memberRef, {
          uid: currentUser.uid,
          displayName: (currentUser.displayName || 'Partenaire').slice(0, 120),
          role: data.ownerId === currentUser.uid ? 'owner' : 'partner',
          joinedAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      await upsertUserActiveRoom(currentUser, cleanCode);

      if (window.location.search.includes('room=')) {
        window.history.replaceState({}, '', window.location.pathname);
      }
      onSelectRoom(cleanCode);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Erreur pour rejoindre le salon.');
      handleFirestoreError(err, OperationType.UPDATE, roomPath);
    } finally {
      setBusy(false);
      setAutoJoining(false);
    }
  };

  useEffect(() => {
    if (!user || !initialRoomCode || autoJoinedRef.current) return;
    autoJoinedRef.current = true;
    setAutoJoining(true);
    joinRoomByCode(user, initialRoomCode);
  }, [user, initialRoomCode]);

  const handleGoogleLogin = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Erreur lors de la connexion Google.'
      );
    } finally {
      setBusy(false);
    }
  };

  const handleCreateRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || busy || !allowNewRooms) return;
    setBusy(true);
    setErrorMsg(null);

    const code = generateRoomCode();
    const roomPath = `rooms/${code}`;

    try {
      await setDoc(doc(db, 'rooms', code), {
        code,
        name: roomName.trim().slice(0, 120) || 'Espace Révision',
        ownerId: user.uid,
        memberUids: [user.uid],
        customRules: DEFAULT_CAHIER_RULES,
        activeLessonId: '',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      await setDoc(doc(db, 'rooms', code, 'members', user.uid), {
        uid: user.uid,
        displayName: (user.displayName || 'Étudiant 1').slice(0, 120),
        role: 'owner',
        joinedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      await upsertUserActiveRoom(user, code);

      onSelectRoom(code);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Erreur création salon.');
      handleFirestoreError(err, OperationType.CREATE, roomPath);
    } finally {
      setBusy(false);
    }
  };

  const handleJoinRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || busy) return;
    await joinRoomByCode(user, joinCode);
  };

  const topControls = (
    <header className="w-full border-b border-stone-200/80 dark:border-white/[0.07] bg-[#f7f6f3]/88 dark:bg-[#090c12]/88 backdrop-blur-xl">
      <div className="max-w-5xl mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-4">
        <span className="inline-flex items-center gap-2.5 text-lg font-bold tracking-tight text-slate-900 dark:text-slate-100 font-display whitespace-nowrap shrink-0">
          <img
            src={appLogo}
            alt="Mon Cahier"
            referrerPolicy="no-referrer"
            className="w-7 h-7 rounded-lg object-cover ring-1 ring-black/10 dark:ring-white/15 shadow-xs shrink-0"
          />
          <span>Mon Cahier</span>
        </span>
        <div className="flex items-center gap-2 shrink-0">
          {onOpenAdmin && (
            <button
              type="button"
              onClick={onOpenAdmin}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-rose-700 hover:bg-rose-800 active:scale-[0.97] text-white rounded-xl transition-all whitespace-nowrap cursor-pointer"
            >
              <Shield className="w-3.5 h-3.5" strokeWidth={1.9} />
              <span>Admin</span>
            </button>
          )}
          <PWAInstallButton />
          <ThemeToggle
            mode={themeMode}
            isDark={isDark}
            onChangeMode={onChangeThemeMode}
            variant="compact"
          />
        </div>
      </div>
    </header>
  );

  if (authLoading || autoJoining) {
    return (
      <div className="min-h-screen flex flex-col">
        {topControls}
        <div className="flex-1 flex items-center justify-center p-6">
          <div className="inline-flex items-center gap-2.5 text-sm text-slate-600 dark:text-slate-300">
            <Loader2 className="w-4 h-4 animate-spin text-rose-700 dark:text-rose-400" />
            {autoJoining
              ? `Connexion directe au salon ${initialRoomCode}...`
              : 'Chargement de votre espace Mon Cahier...'}
          </div>
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="min-h-screen flex flex-col">
        {topControls}
        <main className="flex-1 flex items-center justify-center px-4 sm:px-6 py-8 sm:py-12">
          <div className="max-w-5xl w-full grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-10 items-stretch">
            <div className="lg:col-span-7 flex flex-col justify-between space-y-6">
              <div className="space-y-4">
                <p className="text-xs font-semibold tracking-wide text-rose-700 dark:text-rose-400">
                  {initialRoomCode
                    ? `Invitation directe · Salon ${initialRoomCode}`
                    : 'Cahier bilingue · Français & Darija'}
                </p>
                <h1 className="text-3xl sm:text-4xl font-bold text-slate-900 dark:text-slate-100 font-display leading-[1.15] tracking-tight [text-wrap:balance]">
                  {initialRoomCode
                    ? 'Connectez-vous pour rejoindre le salon partagé'
                    : 'Vos cours PDF & PPTX transformés en cahier fidèle à deux'}
                </h1>
                <p className="text-sm sm:text-base text-slate-600 dark:text-slate-400 leading-relaxed max-w-xl">
                  {initialRoomCode
                    ? 'Une fois connecté avec Google, vous accédez automatiquement aux mêmes modules, cahiers et QCM.'
                    : "Déposez le cours du professeur, obtenez un cahier structuré en 5 couleurs suivi d'explications claires en Darija, exportez en A4 et révisez vos QCM ensemble."}
                </p>
              </div>

              <div className="divide-y divide-stone-200/80 dark:divide-white/[0.08] border-t border-b border-stone-200/80 dark:border-white/[0.08]">
                <div className="py-3.5 flex items-center gap-3.5">
                  <span className="w-8 h-8 rounded-xl bg-rose-700/10 dark:bg-rose-400/15 text-rose-700 dark:text-rose-400 flex items-center justify-center shrink-0">
                    <BookOpen className="w-4 h-4" strokeWidth={1.85} />
                  </span>
                  <div className="text-xs sm:text-sm text-slate-700 dark:text-slate-300">
                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                      Lecture profonde &amp; 3 Révisions
                    </span>{' '}
                    — Schémas, tableaux et notes vérifiés en 3 passes fidèles au cours.
                  </div>
                </div>
                <div className="py-3.5 flex items-center gap-3.5">
                  <span className="w-8 h-8 rounded-xl bg-rose-700/10 dark:bg-rose-400/15 text-rose-700 dark:text-rose-400 flex items-center justify-center shrink-0">
                    <ListChecks className="w-4 h-4" strokeWidth={1.85} />
                  </span>
                  <div className="text-xs sm:text-sm text-slate-700 dark:text-slate-300">
                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                      QCM interactifs à 4 choix
                    </span>{' '}
                    — Correction bilingue immédiate et comparaison des scores à deux.
                  </div>
                </div>
                <div className="py-3.5 flex items-center gap-3.5">
                  <span className="w-8 h-8 rounded-xl bg-rose-700/10 dark:bg-rose-400/15 text-rose-700 dark:text-rose-400 flex items-center justify-center shrink-0">
                    <Users className="w-4 h-4" strokeWidth={1.85} />
                  </span>
                  <div className="text-xs sm:text-sm text-slate-700 dark:text-slate-300">
                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                      Salon synchronisé en direct
                    </span>{' '}
                    — Mêmes modules, mêmes cahiers et export A4 prêts à imprimer.
                  </div>
                </div>
              </div>
            </div>

            <div className="lg:col-span-5 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl overflow-hidden flex flex-col justify-between shadow-sm">
              <div className="relative aspect-[4/3] w-full bg-stone-100 dark:bg-slate-900 overflow-hidden">
                {!heroImgFailed ? (
                  <img
                    src={heroCahierDesk}
                    alt="Cahier de cours médicaux annoté à la main avec code 5 couleurs"
                    referrerPolicy="no-referrer"
                    onError={() => setHeroImgFailed(true)}
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <div className="w-full h-full bg-gradient-to-br from-rose-900 via-rose-800 to-slate-900 flex items-center justify-center p-6 text-white font-display text-2xl font-bold">
                    Mon Cahier
                  </div>
                )}
                <div
                  aria-hidden="true"
                  className="absolute inset-0 bg-gradient-to-t from-black/55 via-black/10 to-transparent"
                />
                <div className="absolute bottom-3.5 left-4 right-4 flex items-center justify-between text-white">
                  <span className="font-display text-base font-bold tracking-tight">
                    Cahier IPS1 · Édition Bilingue
                  </span>
                </div>
              </div>

              <div className="p-6 sm:p-7 flex-1 flex flex-col justify-between space-y-5">
                <div className="space-y-1.5">
                  <h2 className="text-lg font-bold text-slate-900 dark:text-slate-100 font-display">
                    Accès à votre espace
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                    Connectez-vous avec Google pour sauvegarder vos modules et partager votre salon.
                  </p>
                </div>

                {errorMsg && (
                  <div className="bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 text-red-800 dark:text-red-300 text-xs rounded-xl p-3">
                    {errorMsg}
                  </div>
                )}

                <button
                  type="button"
                  onClick={handleGoogleLogin}
                  disabled={busy}
                  className="w-full min-h-[46px] inline-flex items-center justify-center gap-2 px-5 py-3 text-sm font-semibold text-white bg-rose-700 hover:bg-rose-800 active:scale-[0.99] disabled:opacity-60 rounded-xl transition-all duration-150"
                >
                  <LogIn className="w-4 h-4" />
                  {busy ? 'Connexion en cours...' : 'Continuer avec Google'}
                </button>
              </div>
            </div>
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col">
      {topControls}
      <main className="flex-1 flex items-center justify-center px-4 sm:px-6 py-8 sm:py-12">
        <div className="max-w-4xl w-full space-y-7">
          <div className="space-y-1.5">
            <div className="text-xs font-semibold text-rose-700 dark:text-rose-400">
              Bienvenue, {user.displayName || 'Étudiant'}
            </div>
            <h1 className="text-2xl sm:text-3xl font-bold text-slate-900 dark:text-slate-100 font-display tracking-tight [text-wrap:balance]">
              Choisissez ou créez votre Salon d&apos;Étude Partagé
            </h1>
            <p className="text-sm text-slate-600 dark:text-slate-400">
              Partagez le lien d&apos;invitation avec votre partenaire pour ouvrir automatiquement le même espace.
            </p>
          </div>

          {errorMsg && (
            <div className="bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 text-red-800 dark:text-red-300 text-xs rounded-xl p-3">
              {errorMsg}
            </div>
          )}

          {existingRooms.length > 0 && (
            <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-5 space-y-3">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Vos salons récents
              </h2>
              <div className="divide-y divide-stone-100 dark:divide-white/[0.06]">
                {existingRooms.map((room) => (
                  <button
                    key={room.id}
                    type="button"
                    onClick={() => onSelectRoom(room.id)}
                    className="group w-full min-h-[54px] flex items-center justify-between py-3 px-2.5 text-left hover:bg-stone-50 dark:hover:bg-white/[0.04] active:scale-[0.99] rounded-xl transition-all cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                        {room.name}
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums mt-0.5">
                        {room.code} · {room.memberUids.length} membre{room.memberUids.length > 1 ? 's' : ''}
                      </div>
                    </div>
                    <ArrowRight
                      className="w-4 h-4 text-rose-700 dark:text-rose-400 transition-transform duration-200 group-hover:translate-x-0.5 shrink-0"
                      strokeWidth={1.9}
                    />
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6 items-stretch">
            <form
              onSubmit={handleCreateRoom}
              className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-6 flex flex-col justify-between space-y-5"
            >
              <div className="space-y-4">
                <div className="space-y-1">
                  <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display">
                    Créer un nouveau salon
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Créez votre salon puis envoyez le lien en 1 clic.
                  </p>
                </div>
                {allowNewRooms ? (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                      Nom du salon
                    </label>
                    <input
                      type="text"
                      value={roomName}
                      onChange={(e) => setRoomName(e.target.value)}
                      maxLength={120}
                      required
                      className="w-full px-3.5 py-2.5 text-sm bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
                    />
                  </div>
                ) : (
                  <p className="text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 rounded-xl px-3.5 py-3">
                    La création de nouveaux salons est temporairement désactivée. Vous pouvez toujours rejoindre un salon existant avec son code.
                  </p>
                )}
              </div>
              <button
                type="submit"
                disabled={busy || !allowNewRooms}
                className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold text-white bg-rose-700 hover:bg-rose-800 disabled:opacity-50 rounded-xl transition-colors"
              >
                <Plus className="w-4 h-4" />
                Créer le salon
              </button>
            </form>

            <form
              onSubmit={handleJoinRoom}
              className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-6 flex flex-col justify-between space-y-5"
            >
              <div className="space-y-4">
                <div className="space-y-1">
                  <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display">
                    Rejoindre un salon
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Collez le code reçu ou ouvrez directement le lien d&apos;invitation.
                  </p>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                    Code du salon
                  </label>
                  <input
                    type="text"
                    value={joinCode}
                    onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
                    placeholder="CAHIER-XXXXXX"
                    maxLength={32}
                    required
                    className="w-full px-3.5 py-2.5 text-sm font-mono uppercase bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
                  />
                </div>
              </div>
              <button
                type="submit"
                disabled={busy}
                className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold text-slate-900 dark:text-slate-100 bg-stone-100 dark:bg-white/[0.08] hover:bg-stone-200 dark:hover:bg-white/[0.14] disabled:opacity-60 rounded-xl transition-colors"
              >
                <Users className="w-4 h-4" />
                Rejoindre
              </button>
            </form>
          </div>
        </div>
      </main>
    </div>
  );
};
