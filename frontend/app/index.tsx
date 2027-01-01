import React, { useEffect, useState, useCallback, useRef, useMemo } from "react";
import { View, Text, Image, StyleSheet, TouchableOpacity, ScrollView, Platform, useWindowDimensions, ActivityIndicator, Alert } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter, useFocusEffect, useLocalSearchParams } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import { useSettings, themeMuteFillRatio, type ThemeMode } from "../src/SettingsContext";
import {
  getUiChrome,
  uiDayChipStyle,
  uiDaySelectionHaloWidth,
  uiDaySelectionOuterRadius,
  uiFilledLabelStyle,
  uiFlagButtonStyle,
  uiOutlineActionStyle,
  type UiChrome,
} from "../src/uiStyleChrome";
import { api, Preface, EucharisticPrayer, PrefetchProgress } from "../src/api";
import { removeLiturgyEntry } from "../src/offlineCache";
import { localDateStr, italianDateLabel, italianMonthName, italianWeekdayName, addDays, dayOffsetFromToday, parseLocalDate } from "../src/dateUtils";
import { LiturgyDayBanner } from "../src/components/LiturgyDayBanner";
import { HomeSessionSummary } from "../src/components/HomeSessionSummary";
import { HomeHeroIcon } from "../src/components/HomeHeroIcon";
import { FontSizeButtons } from "../src/components/FontSizeButtons";
import { topBarGlyphBox, topBarGlyphSize } from "../src/chromeScale";
import {
  loadSessionsForDate,
  clearSession,
  saveCelebratePick,
  loadCelebratePick,
  routeParamStr,
  routeSearchParam,
  filterHomeSummarySessions,
  filterSessionsForMassFormula,
  type MassSession,
  type CelebrationMode,
  parseCelebrationMode,
} from "../src/massSession";
import {
  getPreferredCeiMassChoice,
  matchPreferredChoice,
  setPreferredCeiMassChoice,
} from "../src/ceiMassFormulaPreference";
import type { CeiMassChoice } from "../src/ceiMassChoices";
import { CeiMassFormulaChoice } from "../src/components/CeiMassFormulaChoice";
import {
  stripCeiMassFormulaFromTitle,
  type CeiMassFormula,
  type CeiMassFormulaOption,
} from "../src/liturgyScraper";
import {
  defaultCelebrationModeForDate,
  eveningFestiveDateISO,
  getMassEveningChoiceContext,
  isSundayEveMassContext,
} from "../src/massEveningContext";
import { getLiturgicalSeason } from "../src/localLiturgy";
import {
  celebrationKindLabel,
  celebrationShortLabel,
  eveningChoiceBannerMessage,
} from "../src/celebrationModeLabels";
import { CelebrateChoiceDialog } from "../src/components/CelebrateChoiceDialog";
import { AppUpdateModal } from "../src/components/AppUpdateModal";
import {
  checkForAppUpdate,
  dismissUpdateUntil,
  getDismissedUpdateCode,
  openApkDownload,
  isAppUpdateSupported,
  type AppUpdateInfo,
} from "../src/appUpdate";
import { HomeDatePickerModal } from "../src/components/HomeDatePickerModal";
import { QuickAccessModal } from "../src/components/QuickAccessModal";
import { loadLiturgyFavorites } from "../src/liturgyFavorites";
import { bannerCeiTitleWithRank, calendarCelebrationBannerTitle, formatCelebrationTitle, homeBannerLiturgicalColor, homeStripDayMeta, liturgicalColorHex, parseBannerCelebration, preparedBannerLiturgyTitle } from "../src/homeBannerUtils";
import {
  ensureQuickCelebrateOptionalSaintSession,
  ensureQuickCelebrateSession,
} from "../src/defaultMassSession";
import { optionalSaintLiturgicalColor } from "../src/optionalSaintLiturgyBundles";
import {
  emptyOptionalSaintHomeResolution,
  homeBannerTitleFromResolution,
  optionalSaintHomeLiturgicalColor,
  optionalSaintStripOverlay,
  resolveOptionalSaintHome,
} from "../src/optionalSaintHome";
import {
  loadOptionalSaintLinePick,
  saveOptionalSaintLinePick,
  type OptionalSaintLinePick,
} from "../src/optionalSaintLinePick";
import {
  loadOptionalSaintsSelection,
  type OptionalSaintsStorage,
} from "../src/optionalSaintsStorage";
import { triggerAppHaptic } from "../src/appHaptics";
import {
  ACTION_LABEL_WEIGHT,
  ACTION_MIN_HEIGHT,
  ACTION_RADIUS,
  ACTION_TITLE_WEIGHT,
} from "../src/uiActionTokens";
import { prefetchMassAndHours } from "../src/ore/prefetch";
import { pruneOldLiturgies } from "../src/offlineCache";
import { unifiedCacheDaysLeft } from "../src/ore/cache";

const webClickable = Platform.OS === "web" ? ({ cursor: "pointer" } as const) : undefined;

function DayChipWrap({
  active,
  styles,
  children,
}: {
  active: boolean;
  styles: Record<string, any>;
  children: React.ReactNode;
}) {
  return (
    <View style={[styles.dayButtonOuter, active && styles.dayButtonOuterActive]}>
      {active && Platform.OS !== "web" ? (
        <View pointerEvents="none" style={styles.dayHaloNear} />
      ) : null}
      {children}
    </View>
  );
}

const STRIP_OFFSETS = [0, 1, 2, 3, 4, 5, 6, 7] as const;

/** Tasto «Celebra subito»: oro, distinto dal verde di «Celebra la Messa». */
const QUICK_CELEBRA_GOLD = "#E0B429";
const ORE_BLUE = "#4DA8DA";
const RITUALI_ORANGE = "#E2A16A";
const DL_CHECK_GREEN = "#4CAF50";

/** Scritte crema sui tasti pieni di Ardesia, Blu notte e Notte morbida. Su Scuro resta il bianco. */
function heroFillLabelColor(theme: ThemeMode, onPrimary: string): string {
  if (theme === "slate" || theme === "bluNotte" || theme === "notteMorbida") return "#F7F4EC";
  return onPrimary;
}

/** Scurisce un riempimento restando sullo stesso colore, così il testo resta più leggibile. */
function mixHexTowardBlack(hex: string, amount: number): string {
  const raw = hex.replace("#", "");
  const full = raw.length === 3 ? raw.split("").map((c) => c + c).join("") : raw;
  const n = parseInt(full, 16);
  if (Number.isNaN(n)) return hex;
  const k = 1 - amount;
  const ch = (shift: number) => Math.max(0, Math.min(255, Math.round(((n >> shift) & 255) * k)));
  return `#${[ch(16), ch(8), ch(0)].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
}

function dayLabelFor(offset: number, date: Date): string {
  if (offset === 0) return "OGGI";
  return italianWeekdayName(date);
}

export default function Home() {
  const router = useRouter();
  const params = useLocalSearchParams<{ date?: string }>();
  const {
    colors,
    scaledFont,
    fontSize,
    celebraSubitoEnabled,
    preparaCelebraEnabled,
    oreEnabled,
    messeRitualiEnabled,
    optionalSaintsUseSelection,
    theme,
    uiStyle,
  } = useSettings();
  const [selectedDateISO, setSelectedDateISO] = useState(() => localDateStr(new Date()));
  const [sessions, setSessions] = useState<MassSession[]>([]);
  const [ceiMassChoice, setCeiMassChoice] = useState<CeiMassChoice>({
    mode: "calendar_day",
    formula: 1,
  });
  const [massFormulaOptions, setMassFormulaOptions] = useState<CeiMassFormulaOption[]>([]);
  const ceiMassFormula = ceiMassChoice.formula;
  const [selectedCelebrateMode, setSelectedCelebrateMode] = useState<CelebrationMode | null>(null);
  const [preparedCounts, setPreparedCounts] = useState<Record<string, number>>({});
  const [celebrateDialogVisible, setCelebrateDialogVisible] = useState(false);
  const [datePickerVisible, setDatePickerVisible] = useState(false);
  const [quickAccessVisible, setQuickAccessVisible] = useState(false);
  const [quickAccessCount, setQuickAccessCount] = useState(0);
  const [quickStarting, setQuickStarting] = useState(false);
  const [dlDaysLeft, setDlDaysLeft] = useState(0);
  const [dlRunning, setDlRunning] = useState(false);
  const [dlProgress, setDlProgress] = useState<PrefetchProgress | null>(null);
  const [prefaces, setPrefaces] = useState<Preface[]>([]);
  const [prayers, setPrayers] = useState<EucharisticPrayer[]>([]);
  const [ceiDayTitle, setCeiDayTitle] = useState("");
  const [stripCeiMeta, setStripCeiMeta] = useState<
    Record<string, { title: string; liturgicalColor: string }>
  >({});
  const [updateInfo, setUpdateInfo] = useState<AppUpdateInfo | null>(null);
  const [updateVisible, setUpdateVisible] = useState(false);
  const [updateBusy, setUpdateBusy] = useState(false);
  const calendarDayRef = useRef(localDateStr(new Date()));
  const selectedDateStrRef = useRef("");
  const updateCheckedRef = useRef(false);
  const [optionalSaintSelection, setOptionalSaintSelection] = useState<OptionalSaintsStorage>({
    selectedByMonthDay: {},
  });
  const [optionalLinePick, setOptionalLinePick] = useState<OptionalSaintLinePick | null>(null);

  const muteFill = (hex: string) => mixHexTowardBlack(hex, themeMuteFillRatio(theme));

  const selectedDate = parseLocalDate(selectedDateISO);
  const selectedSeasonName = getLiturgicalSeason(selectedDate).season;
  const selectedDateStr = selectedDateISO;
  selectedDateStrRef.current = selectedDateISO;
  const todayISO = localDateStr(new Date());
  const stripSelected = dayOffsetFromToday(selectedDateISO) != null;
  const eveningCtx = useMemo(() => getMassEveningChoiceContext(selectedDate), [selectedDate]);
  const saturdayOrdinaryEve = eveningCtx != null && isSundayEveMassContext(eveningCtx);
  const timeDefaultCelebrateMode = defaultCelebrationModeForDate(selectedDate, eveningCtx);
  const selectedDateLabel = italianDateLabel(selectedDate);
  const activeCelebrateMode: CelebrationMode =
    selectedCelebrateMode ??
    (sessions.length === 1
      ? (sessions[0].celebrationMode ?? "calendar_day")
      : timeDefaultCelebrateMode);
  const activeSession = sessions.find(
    (s) => (s.celebrationMode ?? "calendar_day") === activeCelebrateMode,
  );
  const calendarSession = sessions.find(
    (s) => (s.celebrationMode ?? "calendar_day") === "calendar_day",
  );
  const calendarDayFallbackTitle =
    ceiDayTitle ||
    calendarCelebrationBannerTitle(selectedDate) ||
    "Prepara la liturgia per questo giorno";

  const optionalSaintHome = useMemo(() => {
    if (eveningCtx) return emptyOptionalSaintHomeResolution(calendarDayFallbackTitle);
    return resolveOptionalSaintHome({
      useSelection: optionalSaintsUseSelection,
      selectedByMonthDay: optionalSaintSelection.selectedByMonthDay,
      date: selectedDate,
      dateISO: selectedDateISO,
      calendarCeiTitle: calendarDayFallbackTitle,
      savedLinePick: optionalLinePick,
    });
  }, [
    eveningCtx,
    optionalSaintsUseSelection,
    optionalSaintSelection.selectedByMonthDay,
    selectedDate,
    selectedDateISO,
    calendarDayFallbackTitle,
    optionalLinePick,
  ]);

  const activeOptionalSaintId =
    optionalSaintHome.saint && optionalSaintHome.activeLine === "optional"
      ? optionalSaintHome.saint.id
      : undefined;

  const optionalAwareFallback =
    !eveningCtx && optionalSaintHome.saint
      ? homeBannerTitleFromResolution(optionalSaintHome)
      : calendarDayFallbackTitle;

  const bannerTitle =
    preparedBannerLiturgyTitle(activeSession?.liturgyTitle) ||
    (activeCelebrateMode !== "calendar_day" && eveningCtx
      ? celebrationShortLabel(activeCelebrateMode, eveningCtx)
      : "") ||
    optionalAwareFallback;
  const calendarBannerTitle =
    preparedBannerLiturgyTitle(calendarSession?.liturgyTitle) ||
    (eveningCtx
      ? ceiDayTitle || "Messa del giorno di calendario"
      : calendarDayFallbackTitle);
  const selectedStripCeiColor = stripCeiMeta[selectedDateISO]?.liturgicalColor?.trim() || "";
  const calendarBannerColor = homeBannerLiturgicalColor(
    selectedDate,
    "calendar_day",
    eveningCtx,
    calendarBannerTitle,
    selectedStripCeiColor || undefined,
  );
  const calendarLiturgicalColor = homeBannerLiturgicalColor(
    selectedDate,
    activeCelebrateMode,
    eveningCtx,
    bannerTitle,
    selectedStripCeiColor || undefined,
  );
  const optionalSaintColor = optionalSaintHomeLiturgicalColor(optionalSaintHome);
  const optionalLineSwitchSubtitles = useMemo(() => {
    if (!optionalSaintHome.saint) return null;
    const calendarParsed = parseBannerCelebration(
      calendarBannerTitle,
      selectedSeasonName,
      selectedDate,
    );
    const calendarSubtitle =
      calendarParsed.displayTitle.trim() || calendarBannerTitle.trim();
    const optionalSubtitle =
      formatCelebrationTitle(optionalSaintHome.optionalBannerTitle) ||
      optionalSaintHome.optionalBannerTitle.trim();
    return { calendarSubtitle, optionalSubtitle };
  }, [
    optionalSaintHome.saint,
    optionalSaintHome.optionalBannerTitle,
    calendarBannerTitle,
    selectedSeasonName,
    selectedDate,
  ]);
  const liturgicalColor = optionalSaintColor ?? calendarLiturgicalColor;
  const hasPreparedSession = sessions.length > 0;
  const canOpenCelebra =
    hasPreparedSession || (!!activeOptionalSaintId && !!optionalSaintHome.saint);
  const hasDualPrepared = sessions.length >= 2;

  const syncCelebrateSelection = useCallback(
    async (dateStr: string, loaded: MassSession[]) => {
      if (loaded.length === 0) {
        setSelectedCelebrateMode(null);
        return;
      }
      if (loaded.length === 1) {
        const only = loaded[0].celebrationMode ?? "calendar_day";
        setSelectedCelebrateMode(only);
        await saveCelebratePick(dateStr, only);
        return;
      }
      const pick = await loadCelebratePick(dateStr);
      const modes = new Set(loaded.map((s) => s.celebrationMode ?? "calendar_day"));
      if (pick && modes.has(pick)) {
        setSelectedCelebrateMode(pick);
        return;
      }
      const date = parseLocalDate(dateStr);
      const ctx = getMassEveningChoiceContext(date);
      const timeDefault = defaultCelebrationModeForDate(date, ctx);
      const last =
        (modes.has(timeDefault) ? timeDefault : null) ??
        loaded[loaded.length - 1]?.celebrationMode ??
        "calendar_day";
      setSelectedCelebrateMode(last);
      await saveCelebratePick(dateStr, last);
    },
    [],
  );

  const reloadSessions = useCallback(
    async (dateStr: string, formula: CeiMassFormula = 1) => {
      const all = filterHomeSummarySessions(await loadSessionsForDate(dateStr));
      const saved = filterSessionsForMassFormula(all, formula);
      setSessions(saved);
      await syncCelebrateSelection(dateStr, saved);
    },
    [syncCelebrateSelection],
  );

  const reloadPreparedFlags = useCallback(async () => {
    const entries = await Promise.all(
      STRIP_OFFSETS.map(async (offset) => {
        const dateStr = localDateStr(addDays(new Date(), offset));
        const saved = filterHomeSummarySessions(await loadSessionsForDate(dateStr));
        return [dateStr, saved.length] as const;
      }),
    );
    setPreparedCounts(Object.fromEntries(entries));
  }, []);

  const handleResetSession = useCallback(
    async (mode: CelebrationMode) => {
      const formula =
        mode === "calendar_day" && massFormulaOptions.length >= 2 ? ceiMassFormula : 1;
      await clearSession(selectedDateStr, mode, formula);
      const all = filterHomeSummarySessions(await loadSessionsForDate(selectedDateStr));
      const remaining = filterSessionsForMassFormula(all, ceiMassFormula);
      setSessions(remaining);
      setPreparedCounts((prev) => ({ ...prev, [selectedDateStr]: remaining.length }));
      await syncCelebrateSelection(selectedDateStr, remaining);
    },
    [selectedDateStr, syncCelebrateSelection, ceiMassFormula, massFormulaOptions.length],
  );

  const handleSelectCelebrateMode = useCallback(
    async (mode: CelebrationMode) => {
      setSelectedCelebrateMode(mode);
      await saveCelebratePick(selectedDateStr, mode);
    },
    [selectedDateStr],
  );

  const reloadQuickAccessCount = useCallback(async () => {
    const list = await loadLiturgyFavorites();
    setQuickAccessCount(list.length);
  }, []);

  const reloadDlDays = useCallback(async () => {
    setDlDaysLeft(await unifiedCacheDaysLeft(oreEnabled));
  }, [oreEnabled]);

  useEffect(() => {
    void reloadPreparedFlags();
  }, [reloadPreparedFlags]);

  useEffect(() => {
    void reloadQuickAccessCount();
  }, [reloadQuickAccessCount]);

  useEffect(() => {
    (async () => {
      try {
        const [pr, pe] = await Promise.all([api.prefaces(), api.eucharisticPrayers()]);
        setPrefaces(pr.prefaces);
        setPrayers(pe.prayers);
      } catch (e) {
        if (__DEV__) console.log("Home: caricamento prefazi/PE", e);
      }
    })();
  }, []);

  useEffect(() => {
    void reloadSessions(selectedDateISO, ceiMassFormula);
  }, [selectedDateISO, ceiMassFormula, reloadSessions]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const [preferred, opts] = await Promise.all([
        getPreferredCeiMassChoice(selectedDateISO),
        api.getCeiMassFormulaOptions(selectedDateISO),
      ]);
      if (cancelled) return;
      setMassFormulaOptions(opts);
      const choice =
        opts.length >= 2 ? matchPreferredChoice(opts, preferred) : preferred;
      setCeiMassChoice(choice);
      if (opts.length >= 2) {
        setSelectedCelebrateMode(choice.mode);
        void saveCelebratePick(selectedDateISO, choice.mode);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedDateISO]);

  useEffect(() => {
    let cancelled = false;
    setCeiDayTitle("");
    void (async () => {
      try {
        const title = await api.resolveCeiCelebrationTitle(
          selectedDateISO,
          ceiMassChoice.mode,
          ceiMassChoice.formula,
        );
        if (!cancelled) setCeiDayTitle(title);
      } catch (e) {
        if (__DEV__) console.log("Home: titolo CEI", e);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedDateISO, ceiMassChoice.mode, ceiMassChoice.formula]);

  useEffect(() => {
    let cancelled = false;
    setStripCeiMeta({});
    void (async () => {
      for (const offset of STRIP_OFFSETS) {
        if (cancelled) return;
        const dateStr = localDateStr(addDays(new Date(), offset));
        try {
          const meta = await api.resolveCeiCelebrationStripMeta(dateStr, "calendar_day");
          if (!cancelled && meta.title) {
            setStripCeiMeta((prev) => ({ ...prev, [dateStr]: meta }));
          }
        } catch (e) {
          if (__DEV__) console.log("Home: titolo CEI striscia", dateStr, e);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [todayISO]);

  useEffect(() => {
    const dateParam = routeParamStr(params.date) ?? routeSearchParam("date");
    if (dateParam && /^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
      setSelectedDateISO(dateParam);
    }
  }, [params.date]);

  // Aggiornamento APK: fail-soft, una volta per avvio, solo Android.
  useEffect(() => {
    if (updateCheckedRef.current || !isAppUpdateSupported()) return;
    updateCheckedRef.current = true;
    let cancelled = false;
    (async () => {
      try {
        const info = await checkForAppUpdate();
        if (cancelled || !info) return;
        const dismissed = await getDismissedUpdateCode();
        if (dismissed >= info.versionCode) return;
        setUpdateInfo(info);
        setUpdateVisible(true);
      } catch {
        /* ignore */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useFocusEffect(
    useCallback(() => {
      const today = localDateStr(new Date());
      const prevCalendarDay = calendarDayRef.current;
      calendarDayRef.current = today;
      if (prevCalendarDay !== today && selectedDateStrRef.current === prevCalendarDay) {
        setSelectedDateISO(today);
      }
      void reloadSessions(selectedDateStrRef.current, ceiMassFormula);
      void reloadPreparedFlags();
      void reloadQuickAccessCount();
      void reloadDlDays();
      void loadOptionalSaintsSelection().then(setOptionalSaintSelection);
      void loadOptionalSaintLinePick(selectedDateStrRef.current).then(setOptionalLinePick);
      // Giorni di Messa troppo vecchi: libera spazio (le Ore si puliscono al download).
      void pruneOldLiturgies(3);
    }, [reloadSessions, reloadPreparedFlags, reloadQuickAccessCount, reloadDlDays, ceiMassFormula]),
  );

  useEffect(() => {
    void loadOptionalSaintLinePick(selectedDateISO).then(setOptionalLinePick);
  }, [selectedDateISO]);

  const handleOptionalLinePick = (line: OptionalSaintLinePick) => {
    setOptionalLinePick(line);
    void saveOptionalSaintLinePick(selectedDateISO, line);
    const saint = optionalSaintHome.saint;
    if (line === "optional" && saint) {
      void ensureQuickCelebrateOptionalSaintSession(selectedDateISO, saint.id);
    }
  };

  const optionalSaintNavParam = (): { optionalSaint?: string } =>
    activeOptionalSaintId ? { optionalSaint: activeOptionalSaintId } : {};

  const massFormulaNavParam = (): { mode?: string; formula?: string } => {
    if (activeOptionalSaintId || massFormulaOptions.length < 2) return {};
    const out: { mode?: string; formula?: string } = {
      formula: String(ceiMassChoice.formula),
    };
    if (ceiMassChoice.mode !== "calendar_day") out.mode = ceiMassChoice.mode;
    return out;
  };

  const handleMassChoicePick = useCallback(
    async (choice: CeiMassChoice) => {
      if (
        choice.mode === ceiMassChoice.mode &&
        choice.formula === ceiMassChoice.formula
      ) {
        return;
      }
      void triggerAppHaptic("light");
      await setPreferredCeiMassChoice(selectedDateISO, choice);
      setCeiMassChoice(choice);
      setSelectedCelebrateMode(choice.mode);
      await saveCelebratePick(selectedDateISO, choice.mode);
      await Promise.all([
        removeLiturgyEntry(selectedDateISO, choice.mode, choice.formula),
        removeLiturgyEntry(selectedDateISO, ceiMassChoice.mode, ceiMassChoice.formula),
      ]);
      void reloadSessions(selectedDateISO, choice.formula);
    },
    [ceiMassChoice, selectedDateISO, reloadSessions],
  );

  const messaMode: CelebrationMode = activeCelebrateMode;

  const openMessa = () => {
    void triggerAppHaptic("light");
    const navParams: { date?: string; mode: string; optionalSaint?: string; formula?: string } = {
      mode: messaMode,
      ...optionalSaintNavParam(),
      ...massFormulaNavParam(),
    };
    if (selectedDateISO !== todayISO) navParams.date = selectedDateISO;
    router.push({ pathname: "/messa", params: navParams });
  };

  const openOre = () => {
    void triggerAppHaptic("light");
    router.push({ pathname: "/ore", params: { date: selectedDateISO } } as any);
  };

  const startUnifiedDownload = async () => {
    if (dlRunning) return;
    void triggerAppHaptic("light");
    setDlRunning(true);
    setDlProgress({ total: 10, done: 0, failed: [] });
    try {
      const result = await prefetchMassAndHours(10, (p) => setDlProgress({ ...p }), {
        includeHours: oreEnabled,
      });
      await reloadDlDays();
      const ok = result.total - result.failed.length;
      const what = oreEnabled
        ? "giornate (Messa e Liturgia delle Ore)"
        : "giornate di letture della Messa";
      Alert.alert(
        "Download completato",
        `Scaricate ${ok} su ${result.total} ${what}.` +
          (result.failed.length ? `\n\nGiorni incompleti:\n${result.failed.join(", ")}` : ""),
      );
    } catch (e: any) {
      Alert.alert("Errore", String(e?.message || e));
    } finally {
      setDlRunning(false);
      setDlProgress(null);
    }
  };

  const goCelebra = (mode: CelebrationMode) => {
    void triggerAppHaptic("light");
    const navParams: { date?: string; mode: string; optionalSaint?: string; formula?: string } = {
      mode,
      ...optionalSaintNavParam(),
      ...massFormulaNavParam(),
    };
    if (selectedDateISO !== todayISO) navParams.date = selectedDateISO;
    router.push({ pathname: "/celebra" as any, params: navParams });
  };

  const openCelebra = () => {
    if (!canOpenCelebra) return;
    if (hasDualPrepared && !selectedCelebrateMode && !activeOptionalSaintId) {
      setCelebrateDialogVisible(true);
      return;
    }
    const mode =
      selectedCelebrateMode ??
      sessions[sessions.length - 1]?.celebrationMode ??
      defaultCelebrationModeForDate(selectedDate, eveningCtx);
    void (async () => {
      if (activeOptionalSaintId) {
        await ensureQuickCelebrateOptionalSaintSession(
          selectedDateISO,
          activeOptionalSaintId,
        );
      }
      goCelebra(mode);
    })();
  };

  const openCelebraSubito = async () => {
    if (quickStarting) return;
    void triggerAppHaptic("light");
    const evening = getMassEveningChoiceContext(parseLocalDate(selectedDateISO));
    const mode =
      massFormulaOptions.length >= 2
        ? ceiMassChoice.mode
        : (selectedCelebrateMode ??
          defaultCelebrationModeForDate(parseLocalDate(selectedDateISO), evening));
    const formula =
      massFormulaOptions.length >= 2 ? ceiMassChoice.formula : ceiMassFormula;
    setQuickStarting(true);
    try {
      if (activeOptionalSaintId) {
        await ensureQuickCelebrateOptionalSaintSession(selectedDateISO, activeOptionalSaintId);
      } else {
        await ensureQuickCelebrateSession(selectedDateISO, mode, formula);
      }
      const navParams: {
        date?: string;
        mode: string;
        from: string;
        index: string;
        optionalSaint?: string;
        formula?: string;
      } = {
        mode,
        from: "indice",
        index: "1",
        ...optionalSaintNavParam(),
        ...massFormulaNavParam(),
      };
      if (selectedDateISO !== todayISO) navParams.date = selectedDateISO;
      // Un solo caricamento: indice come overlay su /celebra (niente schermata intermedia).
      router.push({ pathname: "/celebra" as any, params: navParams });
    } catch (e) {
      if (__DEV__) console.log("Celebra subito:", e);
      Alert.alert(
        "Celebra subito",
        "Non è stato possibile avviare la celebrazione. Riprova o usa Scegli la liturgia.",
      );
    } finally {
      setQuickStarting(false);
    }
  };

  const celebrateButtonSub = useMemo(() => {
    if (activeOptionalSaintId && optionalSaintHome.optionalBannerTitle) {
      return formatCelebrationTitle(optionalSaintHome.optionalBannerTitle);
    }
    if (hasPreparedSession && activeCelebrateMode) {
      return formatCelebrationTitle(
        celebrationShortLabel(
          activeCelebrateMode,
          eveningCtx,
          activeSession?.liturgyTitle,
        ),
      );
    }
    return null;
  }, [
    activeOptionalSaintId,
    optionalSaintHome.optionalBannerTitle,
    hasPreparedSession,
    activeCelebrateMode,
    eveningCtx,
    activeSession?.liturgyTitle,
  ]);

  const { width: windowWidth } = useWindowDimensions();
  const topBarIconSize = topBarGlyphSize(fontSize, windowWidth < 380 ? 36 : 40);
  const topBarIconBtnSize = topBarGlyphBox(topBarIconSize);
  const chrome = getUiChrome(uiStyle);
  const styles = makeStyles(colors, fontSize, topBarIconBtnSize, chrome, theme);
  const heroIconSize = Math.round(scaledFont(40) * 1.45);
  const compactIconSlot = Math.round(heroIconSize * 0.78);
  /** Stessa colonna icona per «Celebra subito» e «Liturgia delle Ore». */
  const actionIconSlot = Math.round(heroIconSize * 0.78);

  return (
    <SafeAreaView style={styles.container} testID="home-screen">
      <View style={styles.topBar}>
        <View style={styles.brandPill} testID="app-title" accessibilityRole="header">
          <Image
            source={require("../assets/images/brand-mark.png")}
            style={styles.brandMark}
            accessibilityIgnoresInvertColors
          />
          <Text style={styles.appTitle} numberOfLines={2}>
            Celebra e prega facile
          </Text>
        </View>
        <View style={styles.fontBtns}>
          <FontSizeButtons
            decreaseTestID="btn-font-decrease-home"
            increaseTestID="btn-font-increase-home"
          />
        </View>
        <View style={styles.topBarIconGroup}>
          <TouchableOpacity
            style={styles.quickAccessBtn}
            onPress={() => setQuickAccessVisible(true)}
            testID="btn-quick-access"
            accessibilityRole="button"
            accessibilityLabel={`Accesso rapido${quickAccessCount > 0 ? `, ${quickAccessCount} liturgie` : ""}`}
          >
            <View style={styles.topBarIconSlot} pointerEvents="none">
              <Ionicons
                name="star"
                size={topBarIconSize}
                color={QUICK_CELEBRA_GOLD}
              />
            </View>
            {quickAccessCount > 0 ? (
              <View style={styles.quickAccessBadge} testID="quick-access-badge">
                <Text style={styles.quickAccessBadgeText}>{quickAccessCount}</Text>
              </View>
            ) : null}
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.settingsBtn}
            onPress={() => router.push("/impostazioni")}
            testID="btn-settings"
            accessibilityLabel="Impostazioni"
            accessibilityRole="button"
          >
            <View style={styles.topBarIconSlot} pointerEvents="none">
              <Ionicons
                name="settings"
                size={topBarIconSize}
                color={ORE_BLUE}
              />
            </View>
          </TouchableOpacity>
        </View>
      </View>

      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled={false}
        style={styles.homeScroll}
      >
        <View style={styles.daySelector} testID="day-selector">
          {preparaCelebraEnabled ? (
            <View
              style={styles.daySelectorLegend}
              testID="day-selector-legend"
              accessibilityRole="text"
              accessibilityLabel="Pallini: vuoto nessuna liturgia preparata, uno verde una liturgia, due verdi due liturgie"
            >
              <Text style={styles.legendLead} accessibilityElementsHidden>
                Preparata
              </Text>
              <View style={styles.legendItem}>
                <View style={[styles.legendDot, styles.legendDotEmpty]} />
                <Text style={styles.daySelectorLabel}>nessuna</Text>
              </View>
              <View style={styles.legendItem}>
                <View style={[styles.legendDot, styles.legendDotPrepared]} />
                <Text style={styles.daySelectorLabel}>una</Text>
              </View>
              <View style={styles.legendItem}>
                <View style={styles.legendDotsCol}>
                  <View style={[styles.legendDot, styles.legendDotPrepared]} />
                  <View style={[styles.legendDot, styles.legendDotPrepared]} />
                </View>
                <Text style={styles.daySelectorLabel}>due</Text>
              </View>
            </View>
          ) : null}
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.dayButtonsScroll}
            contentContainerStyle={styles.dayButtonsRow}
          >
            {STRIP_OFFSETS.map((offset) => {
              const d = addDays(new Date(), offset);
              const dateStr = localDateStr(d);
              const isActive = dateStr === selectedDateISO;
              const dayNum = d.getDate();
              const label = dayLabelFor(offset, d);
              const isToday = offset === 0;
              const monthLabel = italianMonthName(d);
              const dateSpoken = isToday ? `${dayNum} ${monthLabel}` : `${label} ${dayNum} ${monthLabel}`;
              const stripOptional = optionalSaintStripOverlay({
                useSelection: optionalSaintsUseSelection,
                selectedByMonthDay: optionalSaintSelection.selectedByMonthDay,
                date: d,
                calendarCeiTitle: stripCeiMeta[dateStr]?.title || "",
                savedLinePick: dateStr === selectedDateISO ? optionalLinePick : null,
                isSelectedDate: dateStr === selectedDateISO,
              });
              const stripMeta = homeStripDayMeta(
                d,
                stripCeiMeta[dateStr]?.title,
                stripOptional,
                stripCeiMeta[dateStr]?.liturgicalColor,
              );
              const borderHex = liturgicalColorHex(stripMeta.liturgicalColor, colors);
              // Pallini solo se «Prepara la liturgia» è attivo.
              const prepCount = preparaCelebraEnabled
                ? (preparedCounts[dateStr] ?? 0)
                : 0;
              const isPrepared = prepCount > 0;
              const prepLabel =
                prepCount >= 2
                  ? "due liturgie preparate"
                  : prepCount === 1
                    ? "una liturgia preparata"
                    : "non preparata";
              const celebrationLabel = stripMeta.subtitle
                ? `, ${stripMeta.subtitle}`
                : "";
              const a11yPrep = preparaCelebraEnabled ? `, liturgia ${prepLabel}` : "";
              return (
                <DayChipWrap key={offset} active={isActive} styles={styles}>
                <TouchableOpacity
                  style={[
                    styles.dayButton,
                    { borderColor: borderHex },
                    uiDayChipStyle(chrome, borderHex, isToday),
                    isToday && styles.dayButtonToday,
                    webClickable,
                  ]}
                  onPress={() => setSelectedDateISO(dateStr)}
                  testID={offset === 0 ? "btn-day-today" : `btn-day-${offset}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: isActive }}
                  accessibilityLabel={`${isToday ? `${label}, ${dateSpoken}` : dateSpoken}${celebrationLabel}${a11yPrep}`}
                >
                  {preparaCelebraEnabled ? (
                    prepCount >= 2 ? (
                      <View
                        style={styles.dayStatusDotsStack}
                        pointerEvents="none"
                        testID={`day-status-dots-${offset}`}
                      >
                        <View style={[styles.dayStatusDot, styles.dayStatusDotPrepared]} />
                        <View style={[styles.dayStatusDot, styles.dayStatusDotPrepared]} />
                      </View>
                    ) : (
                      <View
                        style={[
                          styles.dayStatusDotSolo,
                          isPrepared ? styles.dayStatusDotPrepared : styles.dayStatusDotEmpty,
                        ]}
                        pointerEvents="none"
                        testID={`day-status-dot-${offset}`}
                      />
                    )
                  ) : null}
                  {isToday ? (
                    <>
                      <Text style={styles.dayButtonLabel}>{label}</Text>
                      <View style={styles.dayButtonDateRow}>
                        <Text style={styles.dayButtonNum}>{dayNum}</Text>
                        <Text style={styles.dayButtonMonth} numberOfLines={1}>
                          {monthLabel.toLowerCase()}
                        </Text>
                      </View>
                    </>
                  ) : (
                    <>
                      <View style={styles.dayButtonDateRow}>
                        <Text style={styles.dayButtonWeekday} numberOfLines={1}>
                          {label}
                        </Text>
                        <Text style={styles.dayButtonNum}>{dayNum}</Text>
                      </View>
                      <Text style={styles.dayButtonMonthLine} numberOfLines={1}>
                        {monthLabel}
                      </Text>
                    </>
                  )}
                  {stripMeta.subtitle ? (
                    <Text style={styles.dayButtonCelebration}>
                      {stripCeiMassFormulaFromTitle(stripMeta.subtitle)}
                    </Text>
                  ) : null}
                </TouchableOpacity>
                </DayChipWrap>
              );
            })}
            <DayChipWrap active={!stripSelected} styles={styles}>
            <TouchableOpacity
              style={[
                styles.dayButton,
                styles.dayButtonCalendar,
                webClickable,
              ]}
              onPress={() => setDatePickerVisible(true)}
              testID="btn-day-calendar"
              accessibilityRole="button"
              accessibilityState={{ selected: !stripSelected }}
              accessibilityLabel="Scegli un altro giorno dal calendario"
            >
              <Ionicons name="calendar-outline" size={scaledFont(26)} color="#FFFFFF" />
              <Text style={styles.dayButtonLabel} numberOfLines={2}>
                Altri giorni
              </Text>
            </TouchableOpacity>
            </DayChipWrap>
          </ScrollView>
          {!stripSelected ? (
            <Text style={styles.selectedDateHint} testID="home-selected-date-hint">
              Data selezionata: {selectedDateLabel}
            </Text>
          ) : null}
        </View>

        {!eveningCtx ? (
          <LiturgyDayBanner
            dateLabel={selectedDateLabel}
            seasonName={selectedSeasonName}
            ceiTitle={bannerCeiTitleWithRank(bannerTitle, activeCelebrateMode, eveningCtx)}
            liturgicalColor={liturgicalColor}
            celebrationDate={selectedDate}
            optionalSaintId={activeOptionalSaintId}
            optionalLineSwitch={
              optionalSaintsUseSelection &&
              optionalSaintHome.saint &&
              optionalLineSwitchSubtitles
                ? {
                    activeLine: optionalSaintHome.activeLine,
                    calendarLiturgicalColor: calendarBannerColor,
                    optionalLiturgicalColor:
                      optionalSaintLiturgicalColor(optionalSaintHome.saint.id) ?? "bianco",
                    calendarSubtitle: optionalLineSwitchSubtitles.calendarSubtitle,
                    optionalSubtitle: optionalLineSwitchSubtitles.optionalSubtitle,
                    onPick: handleOptionalLinePick,
                  }
                : undefined
            }
            colors={colors}
            fontSize={fontSize}
            framed={false}
            testID="home-day-banner"
          />
        ) : saturdayOrdinaryEve ? (
          activeCelebrateMode === "calendar_day" ? (
            <LiturgyDayBanner
              dateLabel={selectedDateLabel}
              seasonName={selectedSeasonName}
              ceiTitle={bannerCeiTitleWithRank(calendarBannerTitle, "calendar_day", eveningCtx)}
              liturgicalColor={calendarBannerColor}
              celebrationDate={selectedDate}
              colors={colors}
              fontSize={fontSize}
              framed={false}
              testID="home-day-banner-calendar"
            />
          ) : (
            <View style={styles.vigilSelectionBannerWrap} testID="home-vigil-banner-wrap">
              <Text style={styles.vigilSelectionBannerKind}>
                {celebrationKindLabel(activeCelebrateMode, eveningCtx)}
              </Text>
              <LiturgyDayBanner
                dateLabel={selectedDateLabel}
                seasonName={
                  getLiturgicalSeason(parseLocalDate(eveningFestiveDateISO(eveningCtx))).season
                }
                ceiTitle={bannerCeiTitleWithRank(bannerTitle, activeCelebrateMode, eveningCtx)}
                liturgicalColor={liturgicalColor}
                celebrationDate={parseLocalDate(eveningFestiveDateISO(eveningCtx))}
                colors={colors}
                fontSize={fontSize}
                framed={false}
                testID="home-vigil-banner"
              />
            </View>
          )
        ) : (
          <>
            <LiturgyDayBanner
              dateLabel={selectedDateLabel}
              seasonName={selectedSeasonName}
              ceiTitle={calendarBannerTitle}
              liturgicalColor={calendarBannerColor}
              celebrationDate={selectedDate}
              colors={colors}
              fontSize={fontSize}
              framed={false}
              testID="home-day-banner-calendar"
            />
            {activeCelebrateMode !== "calendar_day" ? (
              <View style={styles.vigilSelectionBannerWrap} testID="home-vigil-banner-wrap">
                <Text style={styles.vigilSelectionBannerKind}>
                  {celebrationKindLabel(activeCelebrateMode, eveningCtx)}
                </Text>
                <LiturgyDayBanner
                  dateLabel={selectedDateLabel}
                  seasonName={
                    getLiturgicalSeason(parseLocalDate(eveningFestiveDateISO(eveningCtx))).season
                  }
                  ceiTitle={bannerCeiTitleWithRank(bannerTitle, activeCelebrateMode, eveningCtx)}
                  liturgicalColor={liturgicalColor}
                  celebrationDate={parseLocalDate(eveningFestiveDateISO(eveningCtx))}
                  colors={colors}
                  fontSize={fontSize}
                  framed={false}
                  testID="home-vigil-banner"
                />
              </View>
            ) : null}
          </>
        )}

        {eveningCtx ? (
          <View style={styles.vigilEveBanner} testID="vigil-eve-banner">
            <Ionicons name="moon-outline" size={scaledFont(24)} color={colors.primary} />
            <Text style={styles.vigilEveText}>{eveningChoiceBannerMessage(eveningCtx)}</Text>
          </View>
        ) : null}

        {!activeOptionalSaintId && massFormulaOptions.length >= 2 ? (
          <CeiMassFormulaChoice
            options={massFormulaOptions}
            activeChoice={ceiMassChoice}
            onPick={(c) => void handleMassChoicePick(c)}
            colors={colors}
            fontSize={fontSize}
          />
        ) : null}

        {preparaCelebraEnabled && sessions.length > 0 ? (
          <View style={styles.summariesStack} testID="home-summaries">
            {hasDualPrepared ? (
              <Text style={styles.summariesHint}>Tocca per selezionare la celebrazione</Text>
            ) : null}
            {sessions.map((s) => {
              const mode = parseCelebrationMode(s.celebrationMode);
              return (
                <HomeSessionSummary
                  key={mode}
                  session={s}
                  prefaces={prefaces}
                  prayers={prayers}
                  colors={colors}
                  fontSize={fontSize}
                  scaledFont={scaledFont}
                  kindLabel={celebrationKindLabel(mode, eveningCtx)}
                  liturgySubtitle={celebrationShortLabel(mode, eveningCtx, s.liturgyTitle)}
                  selected={hasDualPrepared && activeCelebrateMode === mode}
                  selectable={hasDualPrepared}
                  onSelect={
                    hasDualPrepared ? () => void handleSelectCelebrateMode(mode) : undefined
                  }
                  onReset={() => handleResetSession(mode)}
                />
              );
            })}
          </View>
        ) : null}

        {celebraSubitoEnabled && !preparaCelebraEnabled ? (
          <View style={styles.flagStack} testID="home-subito-flag-stack">
            <TouchableOpacity
              style={[
                styles.flagBtn,
                styles.flagBtnGold,
                uiFlagButtonStyle(chrome, QUICK_CELEBRA_GOLD),
                webClickable,
                quickStarting && { opacity: 0.7 },
              ]}
              onPress={() => void openCelebraSubito()}
              disabled={quickStarting}
              testID="btn-celebra-subito"
              accessibilityRole="button"
              accessibilityLabel="Celebra subito la Messa con la liturgia di default di questo giorno"
              accessibilityState={{ disabled: quickStarting, busy: quickStarting }}
            >
              <View style={styles.flagLeft}>
                {quickStarting ? (
                  <ActivityIndicator color={QUICK_CELEBRA_GOLD} />
                ) : (
                  <View style={[styles.actionIconSlot, { width: actionIconSlot, height: actionIconSlot }]}>
                    <HomeHeroIcon
                      variant="celebra"
                      size={actionIconSlot}
                      activeColor={QUICK_CELEBRA_GOLD}
                    />
                  </View>
                )}
                <Text style={[styles.flagTitle, styles.flagTitleGold, uiFilledLabelStyle(chrome)]} numberOfLines={2}>
                  {quickStarting ? "Avvio…" : "Celebra subito la Messa"}
                </Text>
              </View>
              <Ionicons
                name="chevron-forward"
                size={Math.round(scaledFont(26))}
                color={QUICK_CELEBRA_GOLD}
                style={styles.flagChevron}
              />
            </TouchableOpacity>
            {oreEnabled ? (
              <TouchableOpacity
                style={[styles.flagBtn, styles.flagBtnOre, uiFlagButtonStyle(chrome, ORE_BLUE), webClickable]}
                onPress={openOre}
                testID="btn-ore"
                accessibilityRole="button"
                accessibilityLabel="Liturgia delle Ore"
              >
                <View style={styles.flagLeft}>
                  <View style={[styles.actionIconSlot, { width: actionIconSlot, height: actionIconSlot }]}>
                    <Ionicons name="book" size={Math.round(actionIconSlot * 0.88)} color={ORE_BLUE} />
                  </View>
                  <Text style={[styles.flagTitle, styles.flagTitleOre, uiFilledLabelStyle(chrome)]} numberOfLines={2}>
                    Liturgia delle Ore
                  </Text>
                </View>
                <Ionicons
                  name="chevron-forward"
                  size={Math.round(scaledFont(26))}
                  color={ORE_BLUE}
                  style={styles.flagChevron}
                />
              </TouchableOpacity>
            ) : null}
            {messeRitualiEnabled ? (
              <TouchableOpacity
                style={[styles.flagBtn, styles.flagBtnRitual, uiFlagButtonStyle(chrome, RITUALI_ORANGE), webClickable]}
                onPress={() => {
                  void triggerAppHaptic("light");
                  router.push("/messe-rituali" as any);
                }}
                testID="btn-messe-rituali"
                accessibilityRole="button"
                accessibilityLabel="Messe votive e rituali"
              >
                <View style={styles.flagLeft}>
                  <View style={[styles.actionIconSlot, { width: actionIconSlot, height: actionIconSlot }]}>
                    <Ionicons
                      name="heart"
                      size={Math.round(actionIconSlot * 0.88)}
                      color={RITUALI_ORANGE}
                    />
                  </View>
                  <Text style={[styles.flagTitle, styles.flagTitleRitual, uiFilledLabelStyle(chrome)]} numberOfLines={2}>
                    Messe votive e rituali
                  </Text>
                </View>
                <Ionicons
                  name="chevron-forward"
                  size={Math.round(scaledFont(26))}
                  color={RITUALI_ORANGE}
                  style={styles.flagChevron}
                />
              </TouchableOpacity>
            ) : null}
          </View>
        ) : (
          <>
            {celebraSubitoEnabled ? (
              <TouchableOpacity
                style={[
                  styles.quickCelebraBtn,
                  styles.quickCelebraBtnOutline,
                  uiOutlineActionStyle(chrome, QUICK_CELEBRA_GOLD),
                  webClickable,
                  quickStarting && { opacity: 0.7 },
                ]}
                onPress={() => void openCelebraSubito()}
                disabled={quickStarting}
                testID="btn-celebra-subito"
                accessibilityRole="button"
                accessibilityLabel="Celebra subito la Messa con la liturgia di default di questo giorno"
                accessibilityState={{ disabled: quickStarting, busy: quickStarting }}
              >
                {quickStarting ? (
                  <ActivityIndicator color={QUICK_CELEBRA_GOLD} />
                ) : (
                  <View style={[styles.actionIconSlot, { width: actionIconSlot, height: actionIconSlot }]}>
                    <HomeHeroIcon
                      variant="celebra"
                      size={actionIconSlot}
                      activeColor={QUICK_CELEBRA_GOLD}
                    />
                  </View>
                )}
                <Text
                  style={[styles.heroTitle, styles.heroTitleGoldOutline, uiFilledLabelStyle(chrome)]}
                  numberOfLines={1}
                >
                  {quickStarting ? "Avvio…" : "Celebra subito la Messa"}
                </Text>
              </TouchableOpacity>
            ) : null}

            {celebraSubitoEnabled && preparaCelebraEnabled ? (
              <Text style={styles.orDivider} testID="home-or-divider">
                oppure
              </Text>
            ) : null}

            {preparaCelebraEnabled ? (
            <View style={styles.heroRow} testID="hero-row">
              <TouchableOpacity
                style={[styles.heroCard, { backgroundColor: muteFill(colors.primary) }, webClickable]}
                onPress={openMessa}
                testID="btn-mass-of-the-day"
                accessibilityRole="button"
                accessibilityLabel="Scegli la liturgia"
              >
                  <Text style={styles.heroTitle} numberOfLines={2}>
                    Scegli la liturgia
                  </Text>
              </TouchableOpacity>

              <View
                style={styles.heroFlowArrow}
                pointerEvents="none"
                accessible={false}
                testID="home-hero-flow-arrow"
              >
                <Ionicons
                  name="arrow-forward"
                  size={Math.round(scaledFont(22))}
                  color="#FFFFFF"
                />
              </View>

              <TouchableOpacity
                style={[
                  styles.heroCard,
                  canOpenCelebra
                    ? { backgroundColor: muteFill(colors.liturgicalGreen) }
                    : styles.heroCardGhost,
                  webClickable,
                ]}
                onPress={openCelebra}
                disabled={!canOpenCelebra}
                testID="btn-celebrate-clean"
                accessibilityRole="button"
                accessibilityLabel={
                  canOpenCelebra
                    ? celebrateButtonSub
                      ? `Celebra la Messa: ${celebrateButtonSub}`
                      : "Celebra la Messa, modalità lettura per l'altare"
                    : "Celebra la Messa, disponibile dopo la preparazione della liturgia"
                }
                accessibilityState={{ disabled: !canOpenCelebra }}
              >
                  <Text
                    style={[
                      styles.heroTitle,
                      !canOpenCelebra && styles.heroTitleGhost,
                    ]}
                    numberOfLines={2}
                  >
                    Celebra la Messa
                  </Text>
                  {celebrateButtonSub ? (
                    <Text style={styles.heroSub} numberOfLines={2}>
                      {celebrateButtonSub}
                    </Text>
                  ) : null}
              </TouchableOpacity>
            </View>
            ) : null}

            {oreEnabled ? (
            <TouchableOpacity
              style={[styles.quickCelebraBtn, styles.oreBtnOutline, uiOutlineActionStyle(chrome, ORE_BLUE), webClickable]}
              onPress={openOre}
              testID="btn-ore"
              accessibilityRole="button"
              accessibilityLabel="Liturgia delle Ore"
            >
              <View style={[styles.actionIconSlot, { width: actionIconSlot, height: actionIconSlot }]}>
                <Ionicons name="book" size={Math.round(actionIconSlot * 0.88)} color={ORE_BLUE} />
              </View>
              <Text style={[styles.heroTitle, styles.heroTitleBlueOutline, uiFilledLabelStyle(chrome)]} numberOfLines={1}>
                Liturgia delle Ore
              </Text>
            </TouchableOpacity>
            ) : null}

            {messeRitualiEnabled ? (
              <TouchableOpacity
                style={[styles.quickCelebraBtn, styles.ritualiBtnOutline, uiOutlineActionStyle(chrome, RITUALI_ORANGE), webClickable]}
                onPress={() => {
                  void triggerAppHaptic("light");
                  router.push("/messe-rituali" as any);
                }}
                testID="btn-messe-rituali"
                accessibilityRole="button"
                accessibilityLabel="Messe votive e rituali"
              >
                <View style={[styles.actionIconSlot, { width: actionIconSlot, height: actionIconSlot }]}>
                  <Ionicons
                    name="heart"
                    size={Math.round(actionIconSlot * 0.88)}
                    color={RITUALI_ORANGE}
                  />
                </View>
                <Text style={[styles.heroTitle, styles.heroTitleRitualOutline, uiFilledLabelStyle(chrome)]} numberOfLines={1}>
                  Messe votive e rituali
                </Text>
              </TouchableOpacity>
            ) : null}
          </>
        )}

        <TouchableOpacity
          style={[
            styles.dlCard,
            uiOutlineActionStyle(chrome, ORE_BLUE),
            dlRunning && { opacity: 0.75 },
            webClickable,
          ]}
          onPress={() => void startUnifiedDownload()}
          disabled={dlRunning}
          testID="btn-download-ore"
          accessibilityRole="button"
          accessibilityLabel={
            oreEnabled
              ? "Scarica 10 giorni di letture della Messa e Liturgia delle Ore"
              : "Scarica 10 giorni di letture della Messa"
          }
          accessibilityState={{ disabled: dlRunning, busy: dlRunning }}
        >
          <View style={styles.dlMain}>
            <Text style={[styles.dlMainLine, uiFilledLabelStyle(chrome)]} numberOfLines={1}>
              Scarica letture
            </Text>
            {oreEnabled ? (
            <Text style={[styles.dlMainLine, uiFilledLabelStyle(chrome)]} numberOfLines={1}>
              e liturgia delle ore
            </Text>
            ) : (
            <Text style={[styles.dlMainLine, uiFilledLabelStyle(chrome)]} numberOfLines={1}>
              della Messa
            </Text>
            )}
          </View>
          <View style={styles.dlSide}>
            {dlRunning ? (
              <>
                <ActivityIndicator color={chrome.mode === "pieni" ? "#FFFFFF" : QUICK_CELEBRA_GOLD} />
                <Text style={styles.dlLabel}>Scaricando</Text>
                <Text style={styles.dlCount}>
                  {dlProgress ? `${dlProgress.done}/${dlProgress.total}` : "…"}
                </Text>
              </>
            ) : (
              <View style={styles.dlSideRow}>
                <Text
                  style={[
                    styles.dlCheck,
                    dlDaysLeft > 0 ? styles.dlCheckReady : styles.dlCheckEmpty,
                  ]}
                >
                  ✓
                </Text>
                <View style={styles.dlSideText}>
                  <Text style={styles.dlLabel}>
                    {dlDaysLeft > 0 ? "Ancora" : "Scarica"}
                  </Text>
                  <Text style={styles.dlCount}>
                    {dlDaysLeft > 0
                      ? `${dlDaysLeft} ${dlDaysLeft === 1 ? "giorno" : "giorni"}`
                      : "10 giorni"}
                  </Text>
                </View>
              </View>
            )}
          </View>
        </TouchableOpacity>

        <View style={styles.compactRow} testID="home-secondary-actions">
          <TouchableOpacity
            style={[
              styles.compactCard,
              { backgroundColor: muteFill(colors.liturgicalPurple) },
              webClickable,
            ]}
            onPress={() => router.push("/calendario")}
            testID="btn-calendar"
            accessibilityRole="button"
            accessibilityLabel="Calendario liturgico"
          >
            <View style={styles.compactIconStack}>
              <HomeHeroIcon
                variant="calendar"
                size={compactIconSlot}
              />
                <Text style={styles.heroTitle} numberOfLines={2}>
                  Calendario liturgico
                </Text>
            </View>
          </TouchableOpacity>

          <TouchableOpacity
            style={[
              styles.compactCard,
              { backgroundColor: muteFill(colors.liturgicalGreen) },
              webClickable,
            ]}
            onPress={() => router.push("/orazionale" as any)}
            testID="btn-orazionale"
            accessibilityRole="button"
            accessibilityLabel="Orazionale, Preghiera Universale"
          >
            <View style={styles.compactIconStack}>
              <HomeHeroIcon
                variant="orazionale"
                size={compactIconSlot}
              />
                <Text style={styles.heroTitle} numberOfLines={2}>
                  Orazionale
                </Text>
            </View>
          </TouchableOpacity>
        </View>

        <Text style={styles.footer}>
          {oreEnabled
            ? "Fonte: chiesacattolica.it · Messa e Liturgia delle Ore"
            : "Fonte: chiesacattolica.it · Letture della Messa"}
        </Text>
      </ScrollView>

      {celebrateDialogVisible ? (
        <CelebrateChoiceDialog
          visible
          sessions={sessions}
          eveningCtx={eveningCtx}
          colors={colors}
          fontSize={fontSize}
          onPick={(mode) => {
            setCelebrateDialogVisible(false);
            void handleSelectCelebrateMode(mode);
            goCelebra(mode);
          }}
          onCancel={() => setCelebrateDialogVisible(false)}
        />
      ) : null}
      <AppUpdateModal
        visible={updateVisible}
        info={updateInfo}
        busy={updateBusy}
        colors={colors}
        onLater={() => {
          setUpdateVisible(false);
          if (updateInfo) void dismissUpdateUntil(updateInfo.versionCode);
        }}
        onUpdate={() => {
          if (!updateInfo) return;
          setUpdateBusy(true);
          void (async () => {
            try {
              await openApkDownload(updateInfo);
            } catch (e) {
              const msg = e instanceof Error ? e.message : "Download o installazione non riuscita.";
              Alert.alert("Aggiornamento", msg);
            } finally {
              setUpdateBusy(false);
            }
          })();
        }}
      />

      {datePickerVisible ? (
        <HomeDatePickerModal
          visible
          initialDateISO={selectedDateISO}
          colors={colors}
          fontSize={fontSize}
          scaledFont={scaledFont}
          optionalSaintsUseSelection={optionalSaintsUseSelection}
          optionalSelectedByMonthDay={optionalSaintSelection.selectedByMonthDay}
          optionalLinePick={optionalLinePick}
          onPick={(dateISO) => {
            setDatePickerVisible(false);
            setSelectedDateISO(dateISO);
            void loadSessionsForDate(dateISO).then((saved) => {
              setPreparedCounts((prev) => ({
                ...prev,
                [dateISO]: filterHomeSummarySessions(saved).length,
              }));
            });
          }}
          onCancel={() => setDatePickerVisible(false)}
        />
      ) : null}

      {quickAccessVisible ? (
        <QuickAccessModal
          visible
          colors={colors}
          fontSize={fontSize}
          scaledFont={scaledFont}
          onClose={() => setQuickAccessVisible(false)}
          onChanged={() => void reloadQuickAccessCount()}
        />
      ) : null}
    </SafeAreaView>
  );
}

const makeStyles = (colors: any, fontSize: number, iconBtnSize: number, chrome: UiChrome, theme: ThemeMode) => {
  const heroFillInk = heroFillLabelColor(theme, colors.onPrimary);
  const heroTextOutline = {
    textShadowColor: "#000000",
    textShadowOffset: { width: 1, height: 1 },
    textShadowRadius: 4,
    ...(Platform.OS === "web"
      ? ({
          textShadow:
            "0 0 2px #000, -1.2px 0 0 #000, 1.2px 0 0 #000, 0 -1.2px 0 #000, 0 1.2px 0 #000, -1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000, 1px 1px 0 #000",
        } as const)
      : {
          // Su native più ombre sovrapposte = cornice più spessa
          textShadowColor: "#000000",
          textShadowOffset: { width: 0, height: 0 },
          textShadowRadius: 5,
        }),
  };

  return StyleSheet.create({
    container: { flex: 1, backgroundColor: colors.background },
    topBar: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingHorizontal: 12,
      paddingVertical: 12,
      borderBottomWidth: 2,
      borderBottomColor: colors.border,
      gap: 8,
      backgroundColor: colors.background,
      zIndex: 30,
      elevation: 16,
      position: "relative",
    },
    brandPill: {
      flex: 1,
      flexShrink: 1,
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      borderWidth: 0,
      borderColor: "transparent",
      borderRadius: 0,
      paddingVertical: 4,
      paddingLeft: 0,
      paddingRight: 8,
      marginRight: 4,
      minWidth: 0,
    },
    brandMark: {
      width: Math.max(34, Math.round(fontSize * 1.05)),
      height: Math.max(34, Math.round(fontSize * 1.05)),
      flexShrink: 0,
    },
    appTitle: {
      flexShrink: 1,
      minWidth: 0,
      fontSize: Math.round(fontSize * 0.78),
      lineHeight: Math.round(fontSize * 0.95),
      fontWeight: "700",
      color: colors.textPrimary,
    },
    topBarIconGroup: {
      flexDirection: "row",
      alignItems: "center",
      flexShrink: 0,
      gap: 2,
      backgroundColor: "transparent",
    },
    topBarIconSlot: {
      width: iconBtnSize,
      height: iconBtnSize,
      alignItems: "center",
      justifyContent: "center",
      overflow: "visible",
    },
    settingsBtn: {
      alignItems: "center",
      justifyContent: "center",
      width: iconBtnSize,
      height: iconBtnSize,
      overflow: "visible",
      flexShrink: 0,
      backgroundColor: "transparent",
    },
    quickAccessBtn: {
      position: "relative",
      alignItems: "center",
      justifyContent: "center",
      width: iconBtnSize,
      height: iconBtnSize,
      overflow: "visible",
      flexShrink: 0,
      backgroundColor: "transparent",
    },
    quickAccessBadge: {
      position: "absolute",
      top: 1,
      right: 1,
      minWidth: 15,
      height: 15,
      borderRadius: 8,
      backgroundColor: ORE_BLUE,
      alignItems: "center",
      justifyContent: "center",
      paddingHorizontal: 4,
    },
    quickAccessBadgeText: {
      fontSize: 9,
      fontWeight: "800",
      color: "#FFFFFF",
    },
    fontBtns: { flexDirection: "row", gap: 6, flexShrink: 0 },
    homeScroll: {
      flex: 1,
      overflow: "hidden",
    },
    content: { paddingHorizontal: 8, paddingTop: 2, paddingBottom: 24, gap: 14 },
    daySelector: {
      paddingTop: 2,
      paddingHorizontal: 0,
      paddingBottom: 0,
      borderWidth: 0,
      borderRadius: 12,
      backgroundColor: "transparent",
      gap: 8,
      overflow: "visible",
    },
    daySelectorLabel: {
      fontSize: Math.min(15, Math.max(11, Math.round(fontSize * 0.42))),
      fontWeight: "600",
      color: colors.textSecondary,
    },
    legendLead: {
      fontSize: Math.min(15, Math.max(11, Math.round(fontSize * 0.42))),
      fontWeight: "800",
      color: colors.textSecondary,
      textTransform: "uppercase",
      letterSpacing: 0.4,
      marginRight: 2,
    },
    daySelectorLegend: {
      flexDirection: "row",
      flexWrap: "wrap",
      gap: 8,
      alignItems: "center",
    },
    legendItem: {
      flexDirection: "row",
      alignItems: "center",
      gap: 5,
    },
    legendDot: {
      width: 10,
      height: 10,
      borderRadius: 5,
    },
    legendDotEmpty: {
      borderWidth: 2,
      borderColor: colors.textSecondary,
      backgroundColor: "transparent",
    },
    legendDotPrepared: {
      backgroundColor: colors.liturgicalGreen,
      borderWidth: 1.5,
      borderColor: "#000000",
    },
    legendDotsCol: {
      flexDirection: "row",
      gap: 3,
      alignItems: "center",
    },
    summariesStack: {
      gap: 12,
    },
    summariesHint: {
      fontSize: Math.round(fontSize * 0.58),
      fontWeight: "800",
      color: colors.textSecondary,
      textTransform: "uppercase",
      letterSpacing: 0.6,
    },
    dayButtonsScroll: {
      overflow: "visible",
    },
    dayButtonsRow: {
      flexDirection: "row",
      gap: chrome.dayRowGap,
      paddingLeft: 8,
      paddingRight: 10,
      paddingTop: 8,
      paddingBottom: 12,
      alignItems: "stretch",
    },
    dayButtonOuter: {
      position: "relative",
      alignSelf: "stretch",
      borderRadius: uiDaySelectionOuterRadius(chrome),
      padding: 5,
    },
    dayButtonOuterActive: Platform.select({
      web: {
        zIndex: 2,
        boxShadow:
          "0 0 0 3px rgba(77, 168, 218, 0.95), 0 0 8px 3px rgba(77, 168, 218, 0.55), 0 0 16px 6px rgba(77, 168, 218, 0.22)",
      },
      default: {
        zIndex: 2,
        ...(chrome.dayHaloBorder > 0
          ? {
              shadowColor: ORE_BLUE,
              shadowOffset: { width: 0, height: 0 },
              shadowOpacity: 0.9,
              shadowRadius: 8,
              elevation: 8,
            }
          : {}),
      },
    }),
    dayHaloNear: {
      position: "absolute",
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      borderRadius: uiDaySelectionOuterRadius(chrome),
      borderWidth: uiDaySelectionHaloWidth(chrome),
      borderColor: ORE_BLUE,
    },
    dayButton: {
      position: "relative",
      // Su Android `flex: 1` imposta flexBasis 0 e fa collassare l'altezza
      // intrinseca dentro lo ScrollView orizzontale. flexGrow conserva la
      // misura del contenuto e poi porta tutti i chip all'altezza del più alto.
      flexGrow: 1,
      width: Math.round(fontSize * 8.4),
      paddingVertical: chrome.mode === "aria" ? 12 : 10,
      paddingHorizontal: 10,
      borderWidth: chrome.dayBorder,
      borderColor: colors.border,
      borderRadius: chrome.dayRadius,
      backgroundColor: "#000000",
      alignItems: "center",
      justifyContent: "flex-start",
      minHeight: Math.round(fontSize * 2.5),
      gap: 6,
      overflow: "visible",
    },
    dayButtonToday: {
      backgroundColor: "#000000",
    },
    dayStatusDot: {
      width: 20,
      height: 20,
      borderRadius: 10,
    },
    dayStatusDotSolo: {
      position: "absolute",
      top: -3,
      right: -3,
      width: 20,
      height: 20,
      borderRadius: 10,
      zIndex: 2,
    },
    dayStatusDotsStack: {
      position: "absolute",
      top: -3,
      right: -3,
      flexDirection: "column",
      gap: 4,
      alignItems: "center",
      zIndex: 2,
    },
    dayStatusDotPrepared: {
      backgroundColor: colors.liturgicalGreen,
      borderWidth: 2,
      borderColor: "#000000",
    },
    dayStatusDotEmpty: {
      borderWidth: 2,
      borderColor: colors.textSecondary,
      backgroundColor: colors.surface,
    },
    dayButtonLabel: {
      fontSize: Math.round(fontSize * 0.85),
      fontWeight: ACTION_LABEL_WEIGHT,
      color: "#FFFFFF",
      textAlign: "center",
      lineHeight: Math.round(fontSize * 1.12),
      flexShrink: 0,
    },
    dayButtonWeekday: {
      fontSize: Math.round(fontSize * 0.78),
      fontWeight: ACTION_LABEL_WEIGHT,
      color: "#FFFFFF",
      textAlign: "center",
      lineHeight: Math.round(fontSize * 1.12),
      flexShrink: 1,
    },
    dayButtonDateRow: {
      flexDirection: "row",
      alignItems: "baseline",
      justifyContent: "center",
      gap: 5,
      flexWrap: "nowrap",
      width: "100%",
      paddingHorizontal: 4,
      paddingTop: 2,
    },
    dayButtonNum: {
      fontSize: Math.round(fontSize * 1.08),
      fontWeight: ACTION_TITLE_WEIGHT,
      color: "#FFFFFF",
      lineHeight: Math.round(fontSize * 1.28),
      flexShrink: 0,
    },
    dayButtonMonth: {
      fontSize: Math.round(fontSize * 0.85),
      fontWeight: "600",
      color: "#FFFFFF",
      lineHeight: Math.round(fontSize * 1.12),
      flexShrink: 1,
    },
    dayButtonMonthLine: {
      fontSize: Math.round(fontSize * 0.85),
      fontWeight: "600",
      color: "#FFFFFF",
      lineHeight: Math.round(fontSize * 1.12),
      textAlign: "center",
      width: "100%",
    },
    dayButtonCelebration: {
      fontSize: Math.round(fontSize * 0.68),
      fontWeight: "400",
      color: "#FFFFFF",
      textAlign: "center",
      lineHeight: Math.round(fontSize * 0.98),
      marginTop: 4,
      width: "100%",
      paddingHorizontal: 2,
    },
    dayButtonCalendar: {
      justifyContent: "center",
      gap: 4,
    },
    selectedDateHint: {
      fontSize: Math.round(fontSize * 0.62),
      fontWeight: "700",
      color: colors.primary,
      textAlign: "center",
      marginTop: 4,
    },
    heroRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
    },
    heroFlowArrow: {
      flexShrink: 0,
      width: Math.max(18, Math.round(fontSize * 0.7)),
      alignItems: "center",
      justifyContent: "center",
    },
    orDivider: {
      fontSize: Math.round(fontSize * 0.72),
      fontWeight: "700",
      color: colors.textSecondary,
      textAlign: "center",
      letterSpacing: 1.2,
      textTransform: "uppercase",
    },
    flagStack: {
      width: "100%",
      gap: chrome.listGap,
    },
    flagBtn: {
      width: "100%",
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 12,
      minHeight: Math.round(ACTION_MIN_HEIGHT * 1.05),
      paddingVertical: chrome.flagPaddingV,
      paddingRight: 14,
      paddingLeft: 14,
      borderRadius: chrome.flagRadius,
      borderWidth: chrome.mode === "classic" || chrome.mode === "aria" ? (chrome.mode === "aria" ? 1.5 : 1.5) : 0,
      borderColor: colors.border,
      backgroundColor: chrome.mode === "pieni" || chrome.mode === "fascia" ? undefined : colors.surface,
      borderLeftWidth:
        chrome.mode === "classic"
          ? 5
          : chrome.flagLeftAsFull
            ? chrome.mode === "aria"
              ? 1.5
              : 5
            : 0,
    },
    flagBtnGold: {
      borderLeftColor: QUICK_CELEBRA_GOLD,
      borderColor: "rgba(224, 180, 41, 0.35)",
    },
    flagBtnOre: {
      borderLeftColor: ORE_BLUE,
      borderColor: "rgba(77, 168, 218, 0.35)",
    },
    flagBtnRitual: {
      borderLeftColor: RITUALI_ORANGE,
      borderColor: "rgba(226, 161, 106, 0.4)",
    },
    flagLeft: {
      flex: 1,
      flexDirection: "row",
      alignItems: "center",
      gap: 14,
      minWidth: 0,
    },
    flagTitle: {
      flex: 1,
      flexShrink: 1,
      fontSize: Math.round(fontSize * 1.22),
      lineHeight: Math.round(fontSize * 1.38),
      fontWeight: ACTION_TITLE_WEIGHT,
      textAlign: "left",
      letterSpacing: Math.round(fontSize * 0.108375),
      fontVariant: ["small-caps"],
      includeFontPadding: false,
    },
    flagTitleGold: {
      color: QUICK_CELEBRA_GOLD,
    },
    flagTitleOre: {
      color: ORE_BLUE,
    },
    flagTitleRitual: {
      color: RITUALI_ORANGE,
    },
    flagChevron: {
      opacity: 0.7,
      flexShrink: 0,
    },
    quickCelebraBtn: {
      width: "100%",
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "flex-start",
      gap: 12,
      paddingVertical: 10,
      paddingHorizontal: 14,
      borderRadius: chrome.actionRadius,
      minHeight: Math.round(ACTION_MIN_HEIGHT * 0.82 * 1.2),
    },
    actionIconSlot: {
      alignItems: "center",
      justifyContent: "center",
      flexShrink: 0,
      overflow: "hidden",
    },
    quickCelebraBtnOutline: {
      backgroundColor: "transparent",
      borderWidth: chrome.outlineBorder,
      borderColor: QUICK_CELEBRA_GOLD,
    },
    oreBtnOutline: {
      backgroundColor: "transparent",
      borderWidth: chrome.outlineBorder,
      borderColor: ORE_BLUE,
    },
    ritualiBtnOutline: {
      backgroundColor: "transparent",
      borderWidth: chrome.outlineBorder,
      borderColor: RITUALI_ORANGE,
    },
    heroCard: {
      flex: 1,
      minWidth: 0,
      paddingVertical: 12,
      paddingHorizontal: 10,
      borderRadius: ACTION_RADIUS,
      alignItems: "center",
      justifyContent: "center",
      minHeight: ACTION_MIN_HEIGHT,
      gap: 4,
    },
    compactIconStack: {
      flexDirection: "column",
      alignItems: "center",
      justifyContent: "center",
      alignSelf: "center",
      width: "100%",
      gap: 8,
    },
    heroCardGhost: {
      backgroundColor: "transparent",
      borderWidth: 2,
      borderColor: colors.border,
      borderStyle: "dashed",
      opacity: 0.58,
    },
    heroTitle: {
      fontSize: Math.round(fontSize * 1.05),
      lineHeight: Math.round(fontSize * 1.18),
      fontWeight: ACTION_TITLE_WEIGHT,
      color: heroFillInk,
      textAlign: "center",
      width: "100%",
      flexShrink: 1,
      includeFontPadding: false,
      textAlignVertical: "center",
      letterSpacing: Math.round(fontSize * 0.15),
      fontVariant: ["small-caps"],
      ...heroTextOutline,
    },
    heroTitleGhost: {
      color: colors.textSecondary,
      fontWeight: ACTION_LABEL_WEIGHT,
      ...heroTextOutline,
    },
    heroTitleGoldOutline: {
      color: QUICK_CELEBRA_GOLD,
      fontSize: Math.round(fontSize * 1.05),
      lineHeight: Math.round(fontSize * 1.18),
      fontVariant: ["small-caps"],
      letterSpacing: Math.round(fontSize * 0.108375),
      flexShrink: 1,
      flex: 1,
      width: "auto",
      textAlign: "left",
      textShadowColor: "transparent",
      textShadowRadius: 0,
      ...(Platform.OS === "web"
        ? ({
            textShadow: "none",
          } as const)
        : {}),
    },
    heroTitleBlueOutline: {
      color: ORE_BLUE,
      fontSize: Math.round(fontSize * 1.05),
      lineHeight: Math.round(fontSize * 1.18),
      fontVariant: ["small-caps"],
      letterSpacing: Math.round(fontSize * 0.108375),
      flexShrink: 1,
      flex: 1,
      width: "auto",
      textAlign: "left",
      textShadowColor: "transparent",
      textShadowRadius: 0,
      ...(Platform.OS === "web"
        ? ({
            textShadow: "none",
          } as const)
        : {}),
    },
    heroTitleRitualOutline: {
      color: RITUALI_ORANGE,
      fontSize: Math.round(fontSize * 1.05),
      lineHeight: Math.round(fontSize * 1.18),
      fontVariant: ["small-caps"],
      letterSpacing: Math.round(fontSize * 0.108375),
      flexShrink: 1,
      flex: 1,
      width: "auto",
      textAlign: "left",
      textShadowColor: "transparent",
      textShadowRadius: 0,
      ...(Platform.OS === "web"
        ? ({
            textShadow: "none",
          } as const)
        : {}),
    },
    heroSub: {
      width: "100%",
      fontSize: Math.round(fontSize * 0.62),
      lineHeight: Math.round(fontSize * 0.82),
      fontWeight: "600",
      color: heroFillInk,
      textAlign: "center",
      marginTop: 2,
      flexShrink: 0,
      letterSpacing: 0.2,
      ...heroTextOutline,
    },
    compactRow: {
      flexDirection: "row",
      alignItems: "stretch",
      gap: 12,
      marginTop: 12,
    },
    dlCard: {
      flexDirection: "row",
      alignItems: "stretch",
      borderWidth: chrome.dlBorder,
      borderColor: ORE_BLUE,
      borderRadius: chrome.dlRadius,
      minHeight: ACTION_MIN_HEIGHT,
      overflow: "hidden",
      backgroundColor: "transparent",
    },
    dlMain: {
      flex: 2,
      minWidth: 0,
      paddingVertical: 12,
      paddingHorizontal: 14,
      justifyContent: "center",
    },
    dlMainLine: {
      color: ORE_BLUE,
      fontWeight: ACTION_TITLE_WEIGHT,
      fontSize: Math.round(fontSize * 0.864),
      lineHeight: Math.round(fontSize * 1.104),
      letterSpacing: 0.4,
    },
    dlSide: {
      flex: 1,
      minWidth: 88,
      borderLeftWidth: 2,
      borderLeftColor: ORE_BLUE,
      alignItems: "center",
      justifyContent: "center",
      paddingVertical: 8,
      paddingHorizontal: 6,
      backgroundColor: "#000000",
      gap: 2,
    },
    dlCheck: {
      fontSize: Math.round(fontSize * 1.85),
      fontWeight: "800",
      lineHeight: Math.round(fontSize * 1.9),
    },
    dlCheckReady: { color: DL_CHECK_GREEN },
    dlCheckEmpty: { color: "#555555" },
    dlSideRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 6,
    },
    dlSideText: {
      alignItems: "flex-start",
      justifyContent: "center",
      gap: 2,
    },
    dlLabel: {
      color: "#FFFFFF",
      fontWeight: "800",
      fontSize: Math.round(fontSize * 0.691),
      textTransform: "uppercase",
    },
    dlCount: {
      color: QUICK_CELEBRA_GOLD,
      fontWeight: "800",
      fontSize: Math.round(fontSize * 0.792),
      textAlign: "left",
    },
    compactCard: {
      flex: 1,
      minWidth: 0,
      paddingVertical: 14,
      paddingHorizontal: 10,
      borderRadius: ACTION_RADIUS,
      alignItems: "center",
      justifyContent: "center",
      minHeight: ACTION_MIN_HEIGHT,
    },
    footer: {
      fontSize: Math.round(fontSize * 0.55),
      color: colors.textSecondary,
      textAlign: "center",
      marginTop: 20,
    },
    vigilEveBanner: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 12,
      padding: 14,
      backgroundColor: colors.surface,
      borderWidth: 2,
      borderColor: colors.primary,
      borderRadius: 12,
    },
    vigilEveText: {
      flex: 1,
      fontSize: Math.round(fontSize * 0.62),
      color: colors.textSecondary,
      fontWeight: "600",
      lineHeight: Math.round(fontSize * 0.9),
    },
    vigilSelectionBannerWrap: {
      marginBottom: 16,
    },
    vigilSelectionBannerKind: {
      fontSize: Math.round(fontSize * 0.58),
      fontWeight: "800",
      textTransform: "uppercase",
      letterSpacing: 0.6,
      color: colors.primary,
      marginBottom: 8,
    },
    offlineBanner: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
      padding: 16,
      backgroundColor: colors.surface,
      borderWidth: 2,
      borderColor: colors.liturgicalGreen,
      borderRadius: 12,
    },
    offlineText: {
      flex: 1,
      fontSize: Math.round(fontSize * 0.65),
      color: colors.textPrimary,
      fontWeight: "600",
    },
    errorBanner: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
      padding: 16,
      backgroundColor: colors.surface,
      borderWidth: 2,
      borderColor: colors.rubrics,
      borderRadius: 12,
    },
    errorText: { flex: 1, fontSize: Math.round(fontSize * 0.65), color: colors.textPrimary },
  });
};
