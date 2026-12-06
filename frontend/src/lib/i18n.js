/**
 * Shell-chrome internationalisation (U-UX-09).
 *
 * Scope decision: the app shell (navigation, search affordances, skip link,
 * system banners) is translated EN/AR and flips text direction for Arabic;
 * page-body copy remains English for now (extracting every string in every
 * page is a separate, larger pass - see future.md U-UX-09). Unknown locales
 * and missing keys fall back to English, never to a raw key.
 *
 * The active locale lives in the persisted settings store; App applies it to
 * <html lang dir> so layout mirroring (flex rows) follows automatically.
 */
import { useSettings } from "@/store/settingsStore.js";

export const LANGUAGES = [
  { value: "en", label: "English", dir: "ltr" },
  { value: "ar", label: "العربية", dir: "rtl" },
];

const STRINGS = {
  en: {
    skipToContent: "Skip to content",
    search: "Search",
    navHome: "Home",
    navChat: "Chat",
    navLibrary: "Library",
    navSearch: "Retrieval lab",
    navDashboard: "Dashboard",
    navSettings: "Settings",
    navDocs: "Docs",
    navStatus: "Status",
    newChat: "New chat",
    offlineEmbeddingsTitle: "Offline embeddings active",
    offlineEmbeddingsBody: "retrieval is keyword-based; answers are weaker.",
    offlineEmbeddingsAction: "Open Settings to pick a real embedding model",
    dismissOfflineWarning: "Dismiss offline embeddings warning",
    language: "Language",
  },
  ar: {
    skipToContent: "تخطَّ إلى المحتوى",
    search: "بحث",
    navHome: "الرئيسية",
    navChat: "المحادثة",
    navLibrary: "المكتبة",
    navSearch: "مختبر الاسترجاع",
    navDashboard: "لوحة التحكم",
    navSettings: "الإعدادات",
    navDocs: "المستندات",
    navStatus: "الحالة",
    newChat: "محادثة جديدة",
    offlineEmbeddingsTitle: "التضمينات دون اتصال نشطة",
    offlineEmbeddingsBody: "الاسترجاع يعتمد على الكلمات المفتاحية؛ الإجابات أضعف.",
    offlineEmbeddingsAction: "افتح الإعدادات لاختيار نموذج تضمين حقيقي",
    dismissOfflineWarning: "تجاهل تحذير التضمينات دون اتصال",
    language: "اللغة",
  },
};

export function dirFor(locale) {
  return locale === "ar" ? "rtl" : "ltr";
}

export function translate(locale, key) {
  return STRINGS[locale]?.[key] ?? STRINGS.en[key] ?? key;
}

export function useI18n() {
  const locale = useSettings((state) => state.locale);
  return {
    locale: locale === "ar" ? "ar" : "en",
    dir: dirFor(locale),
    t: (key) => translate(locale, key),
  };
}
