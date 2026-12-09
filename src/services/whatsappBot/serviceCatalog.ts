import { BotProduct, normalize, searchProducts } from "./catalog";

/**
 * SERVICIO TECNICO: equipo, problema y precio sugerido.
 *
 * Primero se busca en los servicios cargados en el catalogo (kind "service");
 * si no hay uno que encaje, se usa una tabla referencial del mercado de
 * Guayaquil/Ecuador (USD, mano de obra, sin repuestos). El diagnostico es sin
 * costo y el tecnico confirma el precio: el bot siempre lo aclara.
 */

export const DEVICES = [
  { key: "impresora", label: "Impresora", emoji: "🖨️", words: ["impresora", "impresoras", "multifuncion", "plotter", "epson", "canon", "brother", "ricoh", "kyocera"] },
  { key: "laptop", label: "Laptop", emoji: "💻", words: ["laptop", "laptops", "portatil", "notebook", "macbook"] },
  { key: "pc", label: "PC o all in one", emoji: "🖥️", words: ["pc", "computadora", "computador", "cpu", "escritorio", "all in one", "aio", "torre"] },
] as const;

/**
 * Megaprinter SOLO da servicio tecnico a impresoras, laptops y PC (Diego, 9-dic-2026).
 * Monitores, camaras, televisores y linea blanca no: el bot lo dice con amabilidad
 * en vez de abrir un ticket que nadie puede atender.
 */
const NO_SERVICE = [
  { label: "monitores", words: /\bmonitor(es)?\b/ },
  { label: "cámaras de seguridad", words: /\b(camaras?|dvr|nvr|cctv)\b/ },
  { label: "televisores", words: /\b(tv|tele|televisor(es)?|televisiones?|smart ?tv)\b/ },
  {
    label: "línea blanca",
    words: /\b(linea blanca|refri\w*|nevera|congelador\w*|lavadora\w*|secadora\w*|cocina|horno|microondas|licuadora\w*|aire acondicionado|split|calefon|ventilador de pie|electrodomestico\w*)\b/,
  },
];

const REPAIR_WORDS = /\b(repar\w*|arregl\w*|servicio|mantenimiento|tecnic[oa]s?|revis\w*|da(n|ñ)ad[oa]|no (prende|enciende|enfria|congela|lava|funciona|da imagen|graba|calienta)|se (dano|daño|apago|quemo))\b/;

/** Pide reparar o revisar un equipo al que no se le da servicio ("reparan refrigeradoras?"). */
export const asksUnsupportedRepair = (text: string, serviceAsked: boolean) => {
  const label = unsupportedDevice(text);
  return label && (serviceAsked || REPAIR_WORDS.test(normalize(text))) ? label : "";
};

/** Equipo al que NO se le da servicio, si el mensaje habla de uno y no de una impresora, laptop o PC. */
export function unsupportedDevice(text: string): string {
  const value = normalize(text);
  if (detectDevice(text)) return "";
  return NO_SERVICE.find((item) => item.words.test(value))?.label || "";
}

export const NO_SERVICE_REPLY = (label: string) =>
  `Uy, lo siento 🙏 No hacemos servicio técnico de ${label}. Solo reparamos y damos mantenimiento a *impresoras, laptops y PC* 🛠️ Si tienes alguno de esos equipos, con gusto te ayudo 💙`;

export type DeviceKey = (typeof DEVICES)[number]["key"];

export function detectDevice(text: string): DeviceKey | "" {
  const value = ` ${normalize(text)} `;
  return DEVICES.find((device) => device.words.some((word) => value.includes(` ${word} `)))?.key || "";
}

export const deviceLabel = (key: string) => DEVICES.find((device) => device.key === key)?.label || key || "Equipo";
export const deviceEmoji = (key: string) => DEVICES.find((device) => device.key === key)?.emoji || "🛠️";

interface PriceRule {
  device: DeviceKey | "*";
  key: string;
  label: string;
  words: string[];
  min: number;
  max: number;
}

const RULES: PriceRule[] = [
  { device: "impresora", key: "cabezal", label: "Limpieza de cabezal (no imprime bien)", words: ["cabezal", "no imprime", "raya", "rayas", "manchas", "colores", "en blanco", "imprime mal", "borroso", "falta color"], min: 20, max: 35 },
  { device: "impresora", key: "almohadillas", label: "Reseteo de almohadillas", words: ["almohadilla", "almohadillas", "parpadea", "luces", "reset", "resetear"], min: 10, max: 20 },
  { device: "impresora", key: "atasco", label: "Atasco de papel o rodillos", words: ["atasca", "atasco", "no jala", "no coge", "no toma", "rodillo", "rodillos"], min: 15, max: 35 },
  { device: "impresora", key: "tinta_continua", label: "Instalación de tinta continua", words: ["tinta continua", "sistema de tinta"], min: 25, max: 40 },
  { device: "impresora", key: "no_enciende", label: "No enciende (fuente o tarjeta)", words: ["no enciende", "no prende", "no arranca", "tarjeta", "fuente"], min: 35, max: 90 },
  { device: "impresora", key: "mantenimiento", label: "Mantenimiento y limpieza", words: ["mantenimiento", "limpieza", "limpiar", "revision", "revisar"], min: 15, max: 25 },
  { device: "laptop", key: "pantalla", label: "Cambio de pantalla (más el repuesto)", words: ["pantalla", "display", "rota", "rajada", "lineas"], min: 60, max: 150 },
  { device: "laptop", key: "teclado", label: "Cambio de teclado", words: ["teclado", "teclas"], min: 35, max: 70 },
  { device: "laptop", key: "bateria", label: "Batería o carga", words: ["bateria", "no carga", "cargador", "carga"], min: 30, max: 80 },
  { device: "laptop", key: "no_enciende", label: "No enciende (placa)", words: ["no enciende", "no prende", "no arranca", "placa", "se mojo", "agua"], min: 50, max: 150 },
  { device: "*", key: "datos", label: "Recuperación de información", words: ["recuperar", "informacion", "archivos", "fotos", "datos"], min: 40, max: 120 },
  { device: "*", key: "formateo", label: "Formateo e instalación de Windows", words: ["formatear", "formateo", "windows", "virus", "lenta", "lento", "se traba", "se cuelga", "pantallazo"], min: 25, max: 40 },
  { device: "*", key: "upgrade", label: "Instalación de SSD o RAM (más la pieza)", words: ["ssd", "ram", "memoria", "disco", "ampliar", "mejorar"], min: 10, max: 20 },
  { device: "pc", key: "no_enciende", label: "No enciende (fuente o placa)", words: ["no enciende", "no prende", "no arranca", "fuente", "placa"], min: 35, max: 90 },
  { device: "*", key: "mantenimiento", label: "Mantenimiento interno y limpieza", words: ["mantenimiento", "limpieza", "calienta", "ventilador", "ruido", "polvo"], min: 20, max: 35 },
];

const DEFAULTS: Record<DeviceKey, { label: string; min: number; max: number }> = {
  impresora: { label: "Revisión de impresora", min: 15, max: 35 },
  laptop: { label: "Revisión de laptop", min: 20, max: 60 },
  pc: { label: "Revisión de PC", min: 15, max: 50 },
};

export interface ServiceEstimate {
  category: string;
  label: string;
  priceMin: number | null;
  priceMax: number | null;
  priceSource: "catalogo" | "referencial" | "por_cotizar";
}

/** Precio sugerido para un equipo y su problema. */
export function estimateService(device: string, issue: string, catalog: BotProduct[] = []): ServiceEstimate {
  const services = catalog.filter((item) => item.kind === "service");
  const fromCatalog = services.length ? searchProducts(services, `${deviceLabel(device)} ${issue}`, 1)[0] : undefined;
  if (fromCatalog) {
    return { category: fromCatalog.name, label: fromCatalog.name, priceMin: fromCatalog.price, priceMax: fromCatalog.price, priceSource: "catalogo" };
  }
  const value = ` ${normalize(issue)} `;
  const rule = RULES.find((item) => (item.device === "*" || item.device === device) && item.words.some((word) => value.includes(` ${word}`)));
  if (rule) return { category: rule.key, label: rule.label, priceMin: rule.min, priceMax: rule.max, priceSource: "referencial" };
  const fallback = DEFAULTS[device as DeviceKey];
  if (fallback) return { category: "revision", label: fallback.label, priceMin: fallback.min, priceMax: fallback.max, priceSource: "referencial" };
  return { category: "otro", label: "Revisión", priceMin: null, priceMax: null, priceSource: "por_cotizar" };
}

export const priceText = (estimate: ServiceEstimate) =>
  estimate.priceMin === null
    ? "te cotizamos después del diagnóstico"
    : estimate.priceMin === estimate.priceMax
      ? `desde *$${estimate.priceMin.toFixed(2)}*`
      : `*$${estimate.priceMin} – $${estimate.priceMax}*`;

/**
 * Laptop: para cotizar el repuesto o el servicio exacto el asesor necesita el
 * modelo, que casi nadie sabe de memoria. Se pide la foto de la etiqueta y se
 * explica donde esta (pedido de Diego, 9-dic-2026).
 */
export const LAPTOP_LABEL_HINT =
  "📸 Para darte el precio exacto, mándame una *foto de la etiqueta de tu laptop*: dale la vuelta y está *en la parte de abajo*, es un sticker con la marca, el *modelo* (por ejemplo HP 15-dy2xxx o Lenovo IdeaPad 3 15ITL6) y el número de serie. En algunas viene *debajo de la batería* o en el borde de la pantalla. Si está borrosa o no la encuentras, mándame foto del equipo y te ayudamos 🙌";

/** Laptop y CPU/PC: la revision cuesta $10 (pedido de Diego, 9-dic-2026). Impresoras siguen sin costo. */
export const PAID_REVIEW_DEVICES = ["laptop", "pc"];
export const REVIEW_PRICE = 10;
export const hasPaidReview = (device: string) => PAID_REVIEW_DEVICES.includes(device);

/** "Buenos días", "Buenas tardes" o "Buenas noches" segun la hora de Ecuador. */
export function greetingNow(now = new Date()) {
  const hour = Number(new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: "America/Guayaquil" }).format(now));
  return hour < 12 ? "Buenos días" : hour < 19 ? "Buenas tardes" : "Buenas noches";
}

export const PAID_REVIEW_TEXT = (now?: Date) =>
  `${greetingNow(now)} 😊 Sí, sí tenemos servicio técnico 🛠️ La revisión tiene un costo de *$${REVIEW_PRICE}*. Una vez que el técnico tenga el diagnóstico completo, un asesor se comunicará contigo para darte los valores o costos de la reparación 💙`;

/** Primera respuesta al pedir servicio tecnico, segun el equipo que ya se sabe. */
export const serviceIntro = (device: string) => (hasPaidReview(device) ? PAID_REVIEW_TEXT() : "Claro! Te ayudo con el servicio técnico 🛠️");
