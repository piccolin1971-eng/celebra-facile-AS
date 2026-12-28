import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
  Platform,
  ActivityIndicator,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useLocalSearchParams, useRouter } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { DEFAULT_FONT_SIZE, useSettings } from "../src/SettingsContext";
import { resolveBodyFont } from "../src/fontFamily";
import { FontSizeButtons, FONT_SIZE_SEG_HEIGHT } from "../src/components/FontSizeButtons";
import { HomeCircleButton } from "../src/components/HomeCircleButton";
import { CompactStepperSegment } from "../src/components/CompactStepperSegment";
import { ReadingBrightnessButton, ReadingBrightnessRoot, ReadingBrightnessRow } from "../src/components/ReadingBrightnessControl";
import { localDateStr, parseLocalDate } from "../src/dateUtils";
import { oreBodyLineHeight } from "../src/liturgyTypography";
import { ACTION_TITLE_WEIGHT } from "../src/uiActionTokens";
import { chromeScale } from "../src/chromeScale";
import { PinchFontZoom } from "../src/components/PinchFontZoom";
import { invitatoryBlocks } from "../src/ore/assemble";
import { DEFAULT_INVIT_ANT, INVIT_PSALM_IDS } from "../src/ore/bundled";
import { hourHeadMeta, hoursBannerForMeta } from "../src/ore/dayHead";
import { isFirstVespersEve } from "../src/ore/titles";
import { OreBlocksView } from "../src/ore/OreBlocks";
import { migrateOreBlocks, repairInvocationsFiduciaLead } from "../src/ore/parseHour";
import { ensureBenediciteNoGloriaRubric } from "../src/ore/benediciteRubric";
import { invitPsalmOverlapInLodi } from "../src/ore/invitPsalmInLodi";
import { oreFirstAntiphonBlockIndex, oreHymnBlockIndex } from "../src/ore/hymnScrollTarget";
import { enrichPsalmHeads } from "../src/ore/psalmHeadings";
import { ensureHour, invitAntText } from "../src/ore/scraper";
import { hourTitle } from "../src/ore/titles";
import { getUiChrome, uiNavLinkLabelStyle, uiNavLinkStyle } from "../src/uiStyleChrome";
import type { DayHoursCache } from "../src/ore/types";
import type { InvitPsalmId, MediaId, OreBlock, OreHourId } from "../src/ore/types";

const webClickable = Platform.OS === "web" ? ({ cursor: "pointer" } as const) : undefined;
const ORE_BLUE = "#4DA8DA";
const GOLD = "#E0B429";
const AUTO_ON_BG = "#173B4D";
const AUTO_ON_TEXT = "#B8E6FA";
/** px/s. 1 = vecchia 2; poi scala fino a 10 per testo grande. */
const SPD_PX = [0, 6.5, 10, 16, 25, 38, 58, 88, 135, 205, 310];
const SPD_MIN = 1;
const SPD_MAX = 10;
const PSALM_KEY = "ore_invit_psalm";
const MEDIA_KEY = "ore_media_id";
const SPD_KEY = "ore_auto_speed";
const AUTO_KEY = "ore_auto_on";
const LAST_KEY = "ore_last_hour";
const NEXT_GOLD = "#c4b06a";
const FONT_LIT = "LibreBaskerville_400Regular";
const MEDIA_IDS: MediaId[] = ["terza", "sesta", "nona"];
const MEDIA_LABEL: Record<MediaId, string> = { terza: "Terza", sesta: "Sesta", nona: "Nona" };
/** Tasti salmo / ora media @ DEFAULT_FONT_SIZE (26): crescita lineare col carattere di lettura. */
const INVIT_CHIP_W = 60;
const INVIT_CHIP_H = 52;
const INVIT_CHIP_LABEL = 30;
const MEDIA_CHIP_MIN_W = 86;
const MEDIA_CHIP_H = 52;
const MEDIA_CHIP_LABEL = 20;

function oreChipScale(fontSize: number): number {
  if (!Number.isFinite(fontSize) || fontSize <= 0) return 1;
  return fontSize / DEFAULT_FONT_SIZE;
}

function scrollOreReadTo(scrollRef: React.RefObject<ScrollView | null>, y: number) {
  const top = Math.max(0, y);
  scrollRef.current?.scrollTo({ y: top, animated: false });
  if (Platform.OS === "web") {
    const node = (
      scrollRef.current as unknown as { getScrollableNode?: () => { scrollTop: number } }
    )?.getScrollableNode?.();
    if (node) node.scrollTop = top;
  }
}

function routeParamOne(v: unknown): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) {
    const first = v[0];
    return typeof first === "string" ? first : "";
  }
  return "";
}

const SCROLL_INNER_PAD = 16;

function parseHourParam(raw: unknown): OreHourId {
  const v = routeParamOne(raw);
  if (
    v === "invitatorio" ||
    v === "ufficio" ||
    v === "lodi" ||
    v === "ora-media" ||
    v === "vespri" ||
    v === "compieta"
  ) {
    return v;
  }
  return "lodi";
}

export default function OreLeggi() {
  const router = useRouter();
  const params = useLocalSearchParams<{ date?: string; hour?: string; start?: string }>();
  const { colors, fontSize, lineSpacing, fontFamilyId, isBold, uiStyle, oreLatinHymnsEnabled } = useSettings();
  const dateParam = routeParamOne(params.date);
  const dateISO =
    /^\d{4}-\d{2}-\d{2}$/.test(dateParam) ? dateParam : localDateStr(new Date());
  const hour = parseHourParam(params.hour);
  const startParam = routeParamOne(params.start);
  const startAtHymn = startParam === "hymn" && (hour === "lodi" || hour === "ufficio");
  const startAtFirstAnt = startParam === "firstAnt" && hour === "lodi";
  const startScrollTarget = startAtHymn || startAtFirstAnt;
  const scrollStartKey = startAtHymn ? "hymn" : startAtFirstAnt ? "firstAnt" : "top";
  const date = parseLocalDate(dateISO);
  const title = hourTitle(hour, date);
  const lineHeight = oreBodyLineHeight(fontSize, lineSpacing);
  const headFont = resolveBodyFont(fontFamilyId, isBold);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [blocks, setBlocks] = useState<OreBlock[]>([]);
  const [day, setDay] = useState<DayHoursCache | null>(null);
  const [meta, setMeta] = useState(() => hourHeadMeta(dateISO, "", "", hour));
  const [psalmId, setPsalmId] = useState<InvitPsalmId>("94");
  const [mediaId, setMediaId] = useState<MediaId>("terza");
  const [invitAnt, setInvitAnt] = useState(DEFAULT_INVIT_ANT);
  const [speed, setSpeed] = useState(3);
  const [autoOn, setAutoOn] = useState(false);
  const [prefsReady, setPrefsReady] = useState(false);
  const [lodiBlocks, setLodiBlocks] = useState<OreBlock[]>([]);

  const scrollRef = useRef<ScrollView>(null);
  const blockYRef = useRef<Map<number, number>>(new Map());
  const scrollAppliedKeyRef = useRef("");
  const yRef = useRef(0);
  const maxRef = useRef(0);
  const viewHRef = useRef(0);
  const contentHRef = useRef(0);

  const updateMax = useCallback(() => {
    maxRef.current = Math.max(0, contentHRef.current - viewHRef.current);
  }, []);
  const wantAutoRef = useRef(false);
  const autoOnRef = useRef(false);
  const draggingRef = useRef(false);
  const lastTsRef = useRef(0);
  const rafRef = useRef<number | null>(null);
  const speedRef = useRef(3);
  const fontSizeRef = useRef(fontSize);

  autoOnRef.current = autoOn;
  speedRef.current = speed;
  fontSizeRef.current = fontSize;

  const persistAuto = useCallback((on: boolean) => {
    wantAutoRef.current = on;
    void AsyncStorage.setItem(AUTO_KEY, on ? "1" : "0");
  }, []);

  const stopRaf = useCallback(() => {
    if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    lastTsRef.current = 0;
  }, []);

  const stopAuto = useCallback(
    (persist = true) => {
      setAutoOn(false);
      autoOnRef.current = false;
      stopRaf();
      if (persist) persistAuto(false);
    },
    [persistAuto, stopRaf],
  );

  const tick = useCallback((ts: number) => {
    if (!autoOnRef.current) return;
    if (!lastTsRef.current) lastTsRef.current = ts;
    const dt = Math.min(0.05, Math.max(0, (ts - lastTsRef.current) / 1000));
    lastTsRef.current = ts;
    const max = maxRef.current;
    if (max <= 0) {
      rafRef.current = requestAnimationFrame(tick);
      return;
    }
    if (draggingRef.current || yRef.current >= max - 0.5) {
      lastTsRef.current = ts;
      rafRef.current = requestAnimationFrame(tick);
      return;
    }
    const px = (SPD_PX[speedRef.current] || 16) * (fontSizeRef.current / DEFAULT_FONT_SIZE);
    yRef.current = Math.min(max, yRef.current + px * dt);
    scrollRef.current?.scrollTo({ y: yRef.current, animated: false });
    rafRef.current = requestAnimationFrame(tick);
  }, []);

  const startAuto = useCallback(
    (persist = true) => {
      if (maxRef.current > 0 && yRef.current >= maxRef.current - 1) {
        yRef.current = 0;
        scrollRef.current?.scrollTo({ y: 0, animated: false });
      }
      setAutoOn(true);
      autoOnRef.current = true;
      stopRaf();
      rafRef.current = requestAnimationFrame(tick);
      if (persist) persistAuto(true);
    },
    [persistAuto, stopRaf, tick],
  );

  useEffect(() => () => stopAuto(false), [stopAuto]);

  useEffect(() => {
    let cancelled = false;
    let deactivateFn: (() => void) | null = null;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const ka = require("expo-keep-awake");
      deactivateFn = ka.deactivateKeepAwake;
      ka.activateKeepAwakeAsync()
        .then(() => {
          if (cancelled && deactivateFn) {
            try {
              deactivateFn();
            } catch {}
          }
        })
        .catch(() => {});
    } catch (e) {
      console.warn("[ore] expo-keep-awake non disponibile:", e);
    }
    return () => {
      cancelled = true;
      if (deactivateFn) {
        try {
          deactivateFn();
        } catch {}
      }
    };
  }, []);

  useEffect(() => {
    (async () => {
      const p = await AsyncStorage.getItem(PSALM_KEY);
      if (p && INVIT_PSALM_IDS.includes(p as InvitPsalmId)) setPsalmId(p as InvitPsalmId);
      const m = await AsyncStorage.getItem(MEDIA_KEY);
      if (m && MEDIA_IDS.includes(m as MediaId)) setMediaId(m as MediaId);
      const s = parseInt((await AsyncStorage.getItem(SPD_KEY)) || "3", 10);
      if (s >= SPD_MIN && s <= SPD_MAX) setSpeed(s);
      wantAutoRef.current = false;
      setAutoOn(false);
      setPrefsReady(true);
    })();
  }, []);

  useEffect(() => {
    if (loading || !prefsReady) {
      stopRaf();
      return;
    }
    if (wantAutoRef.current) startAuto(false);
  }, [loading, prefsReady, dateISO, hour, startAuto, stopRaf]);

  const applyDay = useCallback(
    (day: Awaited<ReturnType<typeof ensureHour>>, media: MediaId, psalm: InvitPsalmId) => {
      const d = parseLocalDate(dateISO);
      const skipDayBanner =
        (hour === "vespri" || hour === "compieta") && isFirstVespersEve(d);
      const forHour = hourHeadMeta(
        dateISO,
        "",
        skipDayBanner ? "" : day.meta.ceiBanner || hoursBannerForMeta(day.meta),
        hour,
      );
      setMeta({
        ...day.meta,
        seasonLine: forHour.seasonLine,
        psalterLine: forHour.psalterLine,
        colorHex: forHour.colorHex,
      });
      const ant = invitAntText(day);
      setInvitAnt(ant);
      if (hour === "invitatorio") {
        setBlocks(invitatoryBlocks(psalm, ant));
        setError("");
        return;
      }
      const id = hour === "ora-media" ? media : hour;
      const parsed = day.hours[id];
      if (!parsed || !parsed.blocks.length) {
        setBlocks([]);
        setError(parsed?.error || "Testo non disponibile. Connettiti o scarica 10 giorni dalla Home.");
        return;
      }
      const raw = repairInvocationsFiduciaLead(migrateOreBlocks(parsed.blocks, { hour: id }));
      setBlocks(ensureBenediciteNoGloriaRubric(raw));
      setError(parsed.error || "");
    },
    [dateISO, hour],
  );

  useLayoutEffect(() => {
    setLoading(true);
    setBlocks([]);
    setError("");
  }, [dateISO, hour]);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const next = await ensureHour(dateISO, hour);
        if (!live) return;
        setDay(next);
      } catch (e) {
        if (!live) return;
        setError(String((e as Error)?.message || e));
        setDay(null);
      } finally {
        if (live) setLoading(false);
      }
    })();
    return () => {
      live = false;
    };
  }, [dateISO, hour]);

  useEffect(() => {
    if (hour !== "invitatorio") {
      setLodiBlocks([]);
      return;
    }
    let live = true;
    (async () => {
      try {
        const next = await ensureHour(dateISO, "lodi");
        if (!live) return;
        setLodiBlocks(next.hours.lodi?.blocks ?? []);
      } catch {
        if (live) setLodiBlocks([]);
      }
    })();
    return () => {
      live = false;
    };
  }, [dateISO, hour]);

  useEffect(() => {
    if (!day) return;
    applyDay(day, mediaId, psalmId);
  }, [day, mediaId, psalmId, applyDay]);

  useEffect(() => {
    blockYRef.current.clear();
    scrollAppliedKeyRef.current = "";
  }, [dateISO, hour, blocks]);

  const scrollTargetKey = `${dateISO}|${hour}|${scrollStartKey}`;

  const applyOreScrollTarget = useCallback(() => {
    if (loading) return;
    if (scrollAppliedKeyRef.current === scrollTargetKey) return;
    if (!startScrollTarget) {
      scrollAppliedKeyRef.current = scrollTargetKey;
      yRef.current = 0;
      requestAnimationFrame(() => scrollOreReadTo(scrollRef, 0));
      return;
    }
    const displayBlocks = enrichPsalmHeads(blocks);
    if (!displayBlocks.length) return;
    const idx = startAtFirstAnt
      ? oreFirstAntiphonBlockIndex(displayBlocks)
      : oreHymnBlockIndex(displayBlocks);
    if (idx == null) {
      scrollAppliedKeyRef.current = scrollTargetKey;
      yRef.current = 0;
      requestAnimationFrame(() => scrollOreReadTo(scrollRef, 0));
      return;
    }
    const y = blockYRef.current.get(idx);
    if (y == null) return;
    scrollAppliedKeyRef.current = scrollTargetKey;
    const top = Math.max(0, SCROLL_INNER_PAD + y - 4);
    yRef.current = top;
    requestAnimationFrame(() => {
      scrollOreReadTo(scrollRef, top);
      requestAnimationFrame(() => scrollOreReadTo(scrollRef, top));
    });
  }, [loading, startScrollTarget, startAtFirstAnt, blocks, scrollTargetKey]);

  useEffect(() => {
    applyOreScrollTarget();
  }, [applyOreScrollTarget]);

  const scrollTargetBlockIndex = useCallback(
    (raw: OreBlock[]) => {
      const displayBlocks = enrichPsalmHeads(raw);
      return startAtFirstAnt
        ? oreFirstAntiphonBlockIndex(displayBlocks)
        : oreHymnBlockIndex(displayBlocks);
    },
    [startAtFirstAnt],
  );

  const onBlockLayout = useCallback(
    (index: number, y: number) => {
      blockYRef.current.set(index, y);
      if (!startScrollTarget || loading) return;
      const idx = scrollTargetBlockIndex(blocks);
      if (idx !== index) return;
      applyOreScrollTarget();
    },
    [startScrollTarget, loading, blocks, scrollTargetBlockIndex, applyOreScrollTarget],
  );

  const invitLodiOverlap =
    hour === "invitatorio" && lodiBlocks.length
      ? invitPsalmOverlapInLodi(lodiBlocks, psalmId)
      : null;

  const changePsalm = (id: InvitPsalmId) => {
    setPsalmId(id);
    void AsyncStorage.setItem(PSALM_KEY, id);
    setBlocks(invitatoryBlocks(id, invitAnt));
  };

  const changeMedia = (id: MediaId) => {
    setMediaId(id);
    void AsyncStorage.setItem(MEDIA_KEY, id);
  };

  const changeSpeed = (n: number) => {
    const next = Math.max(SPD_MIN, Math.min(SPD_MAX, n));
    setSpeed(next);
    void AsyncStorage.setItem(SPD_KEY, String(next));
  };

  const goToHour = (next: OreHourId, start?: "hymn" | "firstAnt") => {
    void AsyncStorage.setItem(LAST_KEY, next);
    router.push({
      pathname: "/ore-leggi",
      params: { date: dateISO, hour: next, ...(start ? { start } : {}) },
    } as any);
  };

  const chrome = getUiChrome(uiStyle);
  const nextLinkExtra = uiNavLinkStyle(chrome, NEXT_GOLD);
  const nextLinkLabelExtra = uiNavLinkLabelStyle(chrome);
  const styles = makeStyles(colors, fontSize);

  return (
    <ReadingBrightnessRoot>
    <SafeAreaView style={styles.container} testID="ore-read-screen">
      <View>
      <View style={[styles.topBar, { borderBottomColor: colors.border }]}>
        <View style={styles.titleRow}>
          <HomeCircleButton
            onPress={() => router.replace({ pathname: "/", params: { date: dateISO } })}
            testID="btn-ore-read-home"
            accessibilityLabel="Torna alla home"
          />
          <TouchableOpacity
            onPress={() => router.back()}
            accessibilityRole="button"
            accessibilityLabel="Indice delle Ore"
            style={styles.iconBtn}
            testID="btn-ore-back"
            {...webClickable}
          >
            <Ionicons name="chevron-back" size={32} color={colors.textPrimary} />
          </TouchableOpacity>
          <Text style={styles.hourTitle} numberOfLines={1}>
            {title}
          </Text>
          <View style={styles.fonts}>
            <FontSizeButtons
              decreaseTestID="btn-ore-read-a-minus"
              increaseTestID="btn-ore-read-a-plus"
            />
          </View>
        </View>
        <View style={styles.scrollRow}>
          <CompactStepperSegment
            value={speed}
            min={SPD_MIN}
            max={SPD_MAX}
            onChange={changeSpeed}
            decreaseTestID="btn-ore-speed-minus"
            increaseTestID="btn-ore-speed-plus"
            accessibilityLabel="Velocità scorrimento"
          />
          <TouchableOpacity
            onPress={() => (autoOn ? stopAuto(true) : startAuto(true))}
            style={[styles.autoBtn, autoOn && styles.autoOn]}
            accessibilityRole="button"
            accessibilityLabel="Scorrimento automatico"
            accessibilityState={{ selected: autoOn }}
            testID="btn-ore-auto"
            hitSlop={4}
            {...webClickable}
          >
            <Text style={[styles.autoLab, autoOn && styles.autoLabOn]}>Auto</Text>
          </TouchableOpacity>
          <View style={{ flex: 1 }} />
          <ReadingBrightnessButton />
        </View>
      </View>
      <ReadingBrightnessRow />
      </View>

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color={ORE_BLUE} size="large" />
        </View>
      ) : (
        <PinchFontZoom>
        <ScrollView
          ref={scrollRef}
          style={styles.scroll}
          contentContainerStyle={styles.scrollInner}
          onLayout={(e) => {
            viewHRef.current = e.nativeEvent.layout.height;
            updateMax();
          }}
          onContentSizeChange={(_w, h) => {
            contentHRef.current = h;
            updateMax();
            if (startScrollTarget) applyOreScrollTarget();
          }}
          onScroll={(e) => {
            const { contentSize, layoutMeasurement, contentOffset } = e.nativeEvent;
            viewHRef.current = layoutMeasurement.height;
            contentHRef.current = contentSize.height;
            updateMax();
            if (autoOnRef.current && !draggingRef.current) return;
            yRef.current = contentOffset.y;
          }}
          onScrollBeginDrag={() => {
            draggingRef.current = true;
          }}
          onScrollEndDrag={() => {
            draggingRef.current = false;
            lastTsRef.current = 0;
          }}
          onMomentumScrollBegin={() => {
            draggingRef.current = true;
          }}
          onMomentumScrollEnd={() => {
            draggingRef.current = false;
            lastTsRef.current = 0;
          }}
          scrollEventThrottle={16}
          testID="ore-read-scroll"
        >
          {error && !blocks.length ? <Text style={styles.err}>{error}</Text> : null}
          <OreBlocksView
            blocks={blocks}
            meta={meta}
            fontSize={fontSize}
            lineHeight={lineHeight}
            textColor={colors.textPrimary}
            rubricColor={colors.rubrics}
            goldColor={colors.liturgicalWhite}
            headFontFamily={headFont.fontFamily}
            headFontWeight={headFont.fontWeight}
            showLatinOreHymns={oreLatinHymnsEnabled}
            onBlockLayout={startScrollTarget ? onBlockLayout : undefined}
            afterHourHead={
              hour === "ora-media" ? (
                <View style={styles.invNums} accessibilityRole="tablist">
                  {MEDIA_IDS.map((id) => (
                    <TouchableOpacity
                      key={id}
                      onPress={() => changeMedia(id)}
                      style={[styles.invChip, styles.mediaChip, mediaId === id && styles.invChipOn]}
                      accessibilityRole="tab"
                      accessibilityState={{ selected: mediaId === id }}
                      accessibilityLabel={MEDIA_LABEL[id]}
                      testID={`btn-ore-media-${id}`}
                      {...webClickable}
                    >
                      <Text
                        style={[styles.invChipLab, styles.mediaChipLab, mediaId === id && styles.invChipLabOn]}
                        numberOfLines={1}
                      >
                        {MEDIA_LABEL[id]}
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>
              ) : undefined
            }
            afterFirstAnt={
              hour === "invitatorio" ? (
                <View style={styles.invitPsalmPicker}>
                  <View style={styles.invNums} accessibilityRole="tablist">
                    {INVIT_PSALM_IDS.map((id) => (
                      <TouchableOpacity
                        key={id}
                        onPress={() => changePsalm(id)}
                        style={[styles.invChip, psalmId === id && styles.invChipOn]}
                        accessibilityRole="tab"
                        accessibilityState={{ selected: psalmId === id }}
                        {...webClickable}
                      >
                        <Text style={[styles.invChipLab, psalmId === id && styles.invChipLabOn]} numberOfLines={1}>
                          {id}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                  {invitLodiOverlap ? (
                    <View
                      style={styles.invitLodiBanner}
                      accessibilityRole="text"
                      testID="ore-invit-lodi-banner"
                    >
                      <Text style={styles.invitLodiBannerText}>
                        <Text style={styles.invitLodiBannerStrong}>Salmo {invitLodiOverlap.psalmId}</Text>
                        {` è già nelle Lodi di oggi (${invitLodiOverlap.positionLabel}).`}
                      </Text>
                    </View>
                  ) : null}
                </View>
              ) : undefined
            }
          />
          {blocks.length > 0 && hour === "invitatorio" ? (
            <View style={styles.nextWrap}>
              <View style={styles.nextRow}>
                <TouchableOpacity
                  onPress={() => goToHour("lodi", "hymn")}
                  style={[styles.nextBtn, nextLinkExtra]}
                  accessibilityRole="button"
                  accessibilityLabel="Vai alle Lodi, dall'inno"
                  testID="btn-ore-next-lodi"
                  {...webClickable}
                >
                  <Text style={[styles.nextLab, nextLinkLabelExtra]}>Lodi</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={() => goToHour("ufficio", "hymn")}
                  style={[styles.nextBtn, nextLinkExtra]}
                  accessibilityRole="button"
                  accessibilityLabel="Vai all'Ufficio delle letture, dall'inno"
                  testID="btn-ore-next-ufficio"
                  {...webClickable}
                >
                  <Text style={[styles.nextLab, nextLinkLabelExtra]}>Ufficio</Text>
                </TouchableOpacity>
              </View>
            </View>
          ) : null}
          {blocks.length > 0 && hour === "ufficio" ? (
            <View style={styles.nextWrap}>
              <View style={styles.nextRow}>
                <TouchableOpacity
                  onPress={() => goToHour("lodi", "firstAnt")}
                  style={[styles.nextBtn, nextLinkExtra]}
                  accessibilityRole="button"
                  accessibilityLabel="Vai alle Lodi, dalla prima antifona"
                  testID="btn-ore-next-lodi"
                  {...webClickable}
                >
                  <Text style={[styles.nextLab, nextLinkLabelExtra]}>Lodi</Text>
                </TouchableOpacity>
              </View>
            </View>
          ) : null}
        </ScrollView>
        </PinchFontZoom>
      )}
    </SafeAreaView>
    </ReadingBrightnessRoot>
  );
}

const makeStyles = (colors: any, fontSize: number) => {
  const scale = chromeScale(fontSize);
  const chipScale = oreChipScale(fontSize);
  return StyleSheet.create({
    container: { flex: 1, backgroundColor: colors.background },
    topBar: {
      paddingHorizontal: 10,
      paddingTop: 6,
      paddingBottom: 8,
      borderBottomWidth: 1,
      // +~12–15% rispetto a gap 8: un filo più aria tra titolo e riga scroll
      gap: 12,
    },
    titleRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
    },
    scrollRow: {
      flexDirection: "row",
      alignItems: "center",
      flexWrap: "wrap",
      gap: 10,
      paddingLeft: 4,
      marginTop: 2,
    },
    fonts: { flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 },
    iconBtn: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
    hourTitle: {
      flex: 1,
      textAlign: "center",
      color: colors.textPrimary,
      fontWeight: ACTION_TITLE_WEIGHT,
      fontSize: Math.round(fontSize * 0.984),
      letterSpacing: Math.max(0.6, fontSize * 0.045),
      fontVariant: ["small-caps"],
      ...(Platform.OS === "web" ? ({ fontVariant: "small-caps" } as const) : {}),
    },
    autoBtn: {
      borderWidth: 1.5,
      borderColor: ORE_BLUE,
      borderRadius: 999,
      minWidth: Math.round(64 * scale),
      height: Math.round(FONT_SIZE_SEG_HEIGHT * scale),
      paddingHorizontal: Math.round(14 * scale),
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: "rgba(77,168,218,0.08)",
    },
    autoOn: { backgroundColor: AUTO_ON_BG, borderColor: ORE_BLUE },
    autoLab: { color: ORE_BLUE, fontWeight: "800", fontSize: Math.round(14 * scale) },
    autoLabOn: { color: AUTO_ON_TEXT },
    invitPsalmPicker: {
      marginTop: 8,
      marginBottom: 14,
    },
    invNums: {
      flexDirection: "row",
      justifyContent: "center",
      flexWrap: "nowrap",
      gap: Math.round(13 * chipScale),
    },
    invitLodiBanner: {
      marginTop: Math.round(12 * chipScale),
      marginHorizontal: 4,
      borderWidth: 1,
      borderColor: "rgba(224, 180, 41, 0.45)",
      backgroundColor: "rgba(224, 180, 41, 0.1)",
      borderRadius: Math.round(10 * chipScale),
      paddingVertical: Math.round(14 * chipScale),
      paddingHorizontal: Math.round(14 * chipScale),
    },
    invitLodiBannerText: {
      textAlign: "center",
      color: "#e8e0c8",
      fontSize: Math.round(fontSize * 1.12),
      lineHeight: Math.round(fontSize * 1.12 * 1.42),
    },
    invitLodiBannerStrong: {
      color: GOLD,
      fontWeight: "700",
    },
    invChip: {
      width: Math.round(INVIT_CHIP_W * chipScale),
      height: Math.round(INVIT_CHIP_H * chipScale),
      borderRadius: Math.round(10 * chipScale),
      borderWidth: 2,
      borderColor: ORE_BLUE,
      backgroundColor: "#000",
      alignItems: "center",
      justifyContent: "center",
    },
    invChipOn: {
      borderWidth: 3,
      borderColor: GOLD,
    },
    mediaChip: {
      width: undefined,
      minWidth: Math.round(MEDIA_CHIP_MIN_W * chipScale),
      height: Math.round(MEDIA_CHIP_H * chipScale),
      paddingHorizontal: Math.round(14 * chipScale),
    },
    invChipLab: {
      color: "#fff",
      fontWeight: "400",
      fontSize: Math.round(INVIT_CHIP_LABEL * chipScale),
    },
    mediaChipLab: {
      fontSize: Math.round(MEDIA_CHIP_LABEL * chipScale),
      fontWeight: "700",
    },
    invChipLabOn: { color: "#fff" },
    center: { flex: 1, alignItems: "center", justifyContent: "center" },
    scroll: { flex: 1 },
    scrollInner: { padding: 16, paddingBottom: 48 },
    nextWrap: {
      marginTop: 36,
      paddingTop: 22,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: "rgba(196,176,106,0.35)",
      alignItems: "center",
    },
    nextRow: {
      flexDirection: "row",
      justifyContent: "center",
      alignItems: "center",
      gap: 36,
    },
    nextBtn: {
      paddingVertical: 10,
      paddingHorizontal: 8,
      minHeight: 44,
      justifyContent: "center",
    },
    nextLab: {
      fontFamily: FONT_LIT,
      color: NEXT_GOLD,
      fontSize: Math.round(fontSize * 1.14),
      letterSpacing: Math.max(0.8, fontSize * 0.06),
      fontVariant: ["small-caps"],
      ...(Platform.OS === "web" ? ({ fontVariant: "small-caps" } as const) : {}),
    },
    err: { color: colors.textSecondary, marginBottom: 12, fontSize: Math.round(fontSize * 0.7) },
  });
};
