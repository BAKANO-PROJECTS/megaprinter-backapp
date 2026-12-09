import { BankDetails, bankText } from "../transfer.service";
import { detectBank } from "../banks";
import { CARD_SURCHARGE_LABEL, cardTotal } from "../pricing";
import { PRINTERS_DRIVE_REPLY, PRINTERS_INTRO, PRINTERS_MORE_HINT, PRINTERS_MORE_MS, aboutPrinters, isPrinter, printerCatalog, wantsMorePrinters } from "./printers";
import { DEVICES, LAPTOP_LABEL_HINT, NO_SERVICE_REPLY, PAID_REVIEW_TEXT, REVIEW_PRICE, hasPaidReview, serviceIntro, ServiceEstimate, asksUnsupportedRepair, detectDevice, deviceEmoji, deviceLabel, estimateService, priceText, unsupportedDevice } from "./serviceCatalog";
import { BotProduct, catalogOverview, money, normalize, productLine, searchProducts } from "./catalog";
import { Extraction, Extractor } from "./extractor";
import { detectPaymentMethod, extractChoice, extractEmail, isGreeting, isNo, isYes, orderNumberIn, wantsCancel, wantsCatalog, wantsHuman, wantsOptOut, wantsTracking, asksIfBot, claimsPaid, wantsService, wantsSupplies, PARTS, asksOnlyHours, asksServicePrice, asksStoreInfo, coordinatesVisit, followsUpCase, isAck, isHesitation, isShortNo, refersToOption, wantsCash, asksContactNumber, looksEnglish, asksCanonWarranty } from "./intents";
import { storeHoursText, storeInfoText } from "./store";
import { slugify } from "../../utils/slugify";

/**
 * MAQUINA DE ESTADOS DEL BOT DE WHATSAPP.
 *
 * Funcion pura: recibe el estado guardado y el mensaje, devuelve el estado
 * nuevo y la respuesta. Todo lo externo (Mongo, Gemini, Cloudinary) entra por
 * `BotDeps`, asi las pruebas corren sin red. El backend decide cada paso;
 * BuilderBot solo envia `{message}` y enruta por `intencion`.
 *
 * Reglas, en orden: R0 control · R1 comprobante · R2 humano · R3 pedidos ·
 * R4 cancelar · R5 eleccion · R6 datos del paso · R7 confirmar · R8 catalogo y
 * preguntas · R9 siguiente paso.
 */

export type Stage = "idle" | "choosing" | "name" | "email" | "address" | "payment" | "bank" | "confirm" | "ordered" | "ticket_name" | "ticket_device" | "ticket_option" | "ticket_issue" | "ticket_confirm";

export interface CartLine {
  productId: string;
  name: string;
  price: number;
  quantity: number;
}

export interface BotState {
  stage: Stage;
  cart: CartLine[];
  /** Opciones numeradas que el bot acaba de mostrar (para "la 2"). */
  options: Array<{ productId: string; name: string; price: number }>;
  customerName: string;
  customerEmail: string;
  address: string;
  paymentMethod: "card" | "transfer" | null;
  /** Cuenta (banco) que eligio para transferir. */
  bankId: string;
  /** Pidio que no le escriban (queda registrado en la conversacion). */
  optOut: boolean;
  /** Solicitud de servicio tecnico o suministros en curso (la termina un asesor). */
  ticket: {
    type: "servicio_tecnico" | "suministros" | "";
    device: string;
    issue: string;
    stageBefore: Stage;
    nameTries?: number;
    nameSkipped?: boolean;
    deviceTries?: number;
    /** Pieza que pidio cambiar ("pantalla"): se ofrece cambio en taller o cotizacion del repuesto. */
    part?: string;
    /** Lo que eligio: cambio en el taller o solo cotizar el repuesto. */
    mode?: "taller" | "repuesto";
    optionTries?: number;
    /** Etiqueta automatica del ticket (p. ej. "Cotización de repuestos"). */
    tag?: string;
    /** Fotos que mando durante la solicitud (copias en Cloudinary). */
    photos?: string[];
    /** Lo que se vio en una foto que no dice que pieza necesita (se suma cuando la diga). */
    photoNote?: string;
  };
  /** Ultima lista numerada que se eligio: "3" al pedir el nombre puede ser "ver el catalogo" de esa lista. */
  lastOptions?: Array<{ productId: string; name: string; price: number }>;
  orderId: string;
  orderNumber: string;
  lastQuestion: string;
  /** Cuando paso el chat a un asesor (ISO). Mientras dure, "ok"/"sí" no reinician la charla. */
  handoffAt: string;
  /** Ultimo saludo largo (ISO): el segundo saludo del dia va corto. */
  greetedAt: string;
  /** La ultima respuesta ofrecio pasar con un asesor: un "sí" ahora es aceptarlo. */
  offeredHuman: boolean;
  /** La ultima respuesta mostro el menu principal numerado. */
  menuShown: boolean;
  /** Lista que salio de una foto del cliente: si elige, la vista aprende que acerto. */
  photoMatchId?: string;
  /** Cuando se mostro la ultima lista (ISO): una lista vieja no traba el chat. */
  optionsAt?: string;
  /** Cuando se mostro el catalogo de impresoras en fotos: "más" manda el Drive. */
  printersShownAt?: string;
  /** Ultima foto que mando y lo que se vio: "quiero ese producto" la busca en el catalogo. */
  lastImage?: { description: string; searchQuery: string; at: string };
}

export const createInitialState = (): BotState => ({
  stage: "idle",
  cart: [],
  options: [],
  customerName: "",
  customerEmail: "",
  address: "",
  paymentMethod: null,
  bankId: "",
  optOut: false,
  ticket: { type: "", device: "", issue: "", stageBefore: "idle" },
  orderId: "",
  orderNumber: "",
  lastQuestion: "",
  handoffAt: "",
  greetedAt: "",
  offeredHuman: false,
  menuShown: false,
});

const HANDOFF_MS = 60 * 60 * 1000;
const GREETING_MS = 12 * 60 * 60 * 1000;
/** Una lista de opciones de hace mas de 2 h ya no esta "a la vista" (chat real 17-oct: pidio un numero sin lista). */
const OPTIONS_MS = 2 * 60 * 60 * 1000;
/** "Quiero ese producto" se refiere a la ultima foto durante 30 min. */
const LAST_IMAGE_MS = 30 * 60 * 1000;
/** Equipos que vende la tienda: si la IA los ve, es un producto aunque la foto sea "otra cosa". */
const STORE_ITEMS = /\b(laptops?|portatil|notebook|computadora|pc|all in one|impresoras?|multifuncional|monitor(es)?|camaras?|tintas?|toner|macbook|tablet)\b/;
/** "Quiero ese producto", "cuál hay", "tienen de esos", "uno así": habla de la foto que acaba de mandar. */
const REFERS_TO_IMAGE = /\b(ese|esa|este|esta|estos|estas|esos|esas|eso|esto)( producto| modelo| equipo| laptop| impresora| monitor)?\b|\b(cual(es)? hay|tienen|hay (de )?(esos|esas|eso)|uno asi|una asi|igual(es)?|parecid\w*|de la (foto|imagen)|lo tienen|la tienen|otra de estas|otro de estos)\b/;
const within = (iso: string, ms: number) => Boolean(iso) && Date.now() - Date.parse(iso) < ms;

/** Intencion para las Rules de BuilderBot. */
export type Intent = "conversar" | "menu" | "dudas" | "consultar_pedido" | "orden_creada" | "comprobante_recibido";
/**
 * Decision para las Rules de BuilderBot (campo `route`). El mensaje ya viene
 * listo en `message`; la ruta solo dice a que flow saltar despues de enviarlo.
 * Ver docs/whatsapp-bot.md (seccion "Flujos").
 */
export const ROUTES = [
  "conversation", // seguir conversando (sin Rule)
  "catalog", // mostro el resumen del catalogo
  "confirmOrder", // mostro el resumen del pedido y espera "si"
  "checkoutCard", // pedido creado, pago con tarjeta (link en paymentLink)
  "checkoutTransfer", // pedido creado, pago por transferencia (espera comprobante)
  "checkoutAdvisor", // pedido creado sin metodo de pago: lo cierra un asesor
  "awaitingReceipt", // pedido por transferencia abierto: se pidio la foto del comprobante
  "receiptReceived", // llego el comprobante, queda en revision
  "searchOrder", // respondio el estado de sus pedidos
  "human", // pidio una persona: silenciar el bot
] as const;
export type Route = (typeof ROUTES)[number];

export interface TurnResult {
  state: BotState;
  reply: string;
  route: Route;
  intent: Intent;
  step: Stage;
  decision: string;
  orderNumber?: string;
  paymentLink?: string;
  paymentMethod?: "card" | "transfer" | null;
  total?: number;
  /** Paso nuevo a un asesor: avisar al equipo (correo). No se repite si ya se aviso hace poco. */
  notifyTeam?: boolean;
  /** Fotos de los productos que se muestran (el controlador las pone antes del texto). */
  images?: { url: string; caption: string }[];
  /** Aviso para la campana del panel. */
  alert?: { type: "warranty_canon"; title: string; body: string };
}

export interface TurnInput {
  message: string;
  /** URL del archivo que mando el cliente (comprobante). */
  mediaUrl?: string;
  /** Llego un archivo pero BuilderBot no mando su URL (tipo segun el evento). */
  mediaWithoutUrl?: boolean;
  mediaEvent?: "video" | "audio" | "file";
  history?: string;
}

export interface CreatedOrder {
  orderId: string;
  orderNumber: string;
  total: number;
  paymentLink: string;
}

/** Resultado de un archivo que mando el cliente (lo analiza la IA antes de decidir). */
export type ReceiptOutcome =
  | { status: "stored"; orderNumber: string; total: number; detectedAmount: number | null; amountMatches: boolean | null; isReceipt: boolean | null }
  | { status: "no_order" }
  | {
      status: "image";
      kind: "product" | "other";
      description: string;
      searchQuery: string;
      productIds: string[];
      exactMatch: boolean;
      /** Foto guardada para el aprendizaje de la vista (PhotoMatch). */
      photoMatchId?: string;
      /** Copia de la foto en Cloudinary (se adjunta al ticket). */
      photoUrl?: string;
      /** Pedido por transferencia que sigue esperando comprobante (para recordarlo). */
      pendingOrderNumber?: string;
    }
  | { status: "video" | "audio" | "unsupported" | "error" };

export interface OrderSummary {
  id: string;
  orderNumber: string;
  carrier?: string;
  trackingNumber?: string;
  trackingUrl?: string;
  status: string;
  source: string;
  total: number;
  transferStatus: string;
  paymentLink: string;
  createdAt: Date;
}

/** Resultado de verificar con Payphone un pago con tarjeta que el cliente dice haber hecho. */
export interface CardCheck {
  outcome: "already_paid" | "paid_now" | "pending" | "rejected" | "mismatch" | "error";
  orderNumber: string;
  total: number;
  paymentLink: string;
}

export interface TicketDraft {
  type: "servicio_tecnico" | "suministros";
  customerName: string;
  device: string;
  issue: string;
  estimate: ServiceEstimate | null;
  /** Etiquetas automaticas ("Cotización de repuestos"). */
  tags: string[];
  /** Fotos que mando el cliente durante la solicitud. */
  photos: string[];
}

export interface BotDeps {
  loadCatalog: () => Promise<BotProduct[]>;
  extract: Extractor;
  createOrder: (state: BotState) => Promise<CreatedOrder>;
  receiveReceipt: (orderId: string, mediaUrl: string) => Promise<ReceiptOutcome>;
  /** Verifica con Payphone el pago con tarjeta del pedido del chat (o el ultimo del telefono). null si no hay. */
  checkCardPayment: (orderId: string) => Promise<CardCheck | null>;
  /** Registra el ticket de servicio tecnico o suministros y avisa al equipo. */
  createTicket: (draft: TicketDraft) => Promise<{ ticketNumber: string }>;
  /** Pedidos del telefono del chat, o el pedido con ese numero ("MP-00012"). */
  findOrders: (orderNumber?: string) => Promise<OrderSummary[]>;
  /** Cuentas activas para transferir (vacio = transferencias apagadas). */
  banks: BankDetails[];
  cardEnabled: boolean;
  supportPhone: string;
  storeUrl: string;
}

// ─── Textos ──────────────────────────────────────────────────────────────────

const QUESTIONS: Partial<Record<Stage, string>> = {
  name: "A nombre de quién va tu pedido? 😊 Pásame tu nombre y apellido",
  email: "Y tu correo? 📧 Ahí te llega la confirmación de tu compra",
  address: "A qué dirección y ciudad te lo enviamos? 🚚 Si prefieres retirarlo en la tienda, escríbeme *retiro* 🏪",
  payment: `Cómo prefieres pagar? 💳\n*1.* Tarjeta (link seguro de Payphone 🔒, +${CARD_SURCHARGE_LABEL})\n*2.* Transferencia bancaria 🏦 (precio publicado)`,
};

/** Pregunta del paso. En "bank" solo se nombran los bancos: la cuenta se envia cuando elige. */
function questionFor(stage: Stage, deps: BotDeps) {
  if (stage === "bank") {
    const list = deps.banks.map((account, index) => `*${index + 1}.* ${account.bank}`).join("\n");
    return `A qué banco te queda mejor transferir? 🏦✨\n${list}\n\nRespóndeme con el número o el nombre del banco 😊`;
  }
  return QUESTIONS[stage as keyof typeof QUESTIONS] || "";
}

const chosenBank = (state: BotState, deps: BotDeps) => deps.banks.find((account) => account.id === state.bankId) || null;

/**
 * Menu principal numerado: el cliente elige con el numero (pedido del cliente,
 * oct-2026: "cuentame que buscas" sin opciones no guiaba a nadie).
 */
export const MENU = [
  { key: "impresoras", label: "🖨️ Impresoras", categories: /impresora/ },
  { key: "laptops", label: "💻 Laptops y computadoras", categories: /laptop|all in one/ },
  { key: "monitores", label: "🖥️ Monitores", categories: /monitor/ },
  { key: "camaras", label: "📹 Cámaras de seguridad", categories: /camara/ },
  { key: "servicio", label: "🛠️ Servicio técnico" },
  { key: "suministros", label: "🧴 Suministros (tintas, tóner, repuestos)" },
  // Pedido del cliente (17-oct): cotizar solo la pieza; el ticket sale con la etiqueta "Cotización de repuestos".
  { key: "repuestos", label: "🔧 Cotización de repuestos" },
  { key: "catalogo", label: "📚 Ver el catálogo completo" },
  { key: "asesor", label: "🙋 Hablar con un asesor" },
] as const;
const MENU_LIST = MENU.map((item, index) => `*${index + 1}.* ${item.label}`).join("\n");
// Pedido del cliente (oct-2026): que el cliente diga si busca un producto, un servicio o el catalogo.
const ASK_PRODUCT = `Indícame en qué producto o servicio estás interesado 👇\n\n${MENU_LIST}\n\nRespóndeme con el número de la opción 😊 También puedes mandarme una foto de lo que buscas 📸`;

export const FALLBACK_MESSAGE = ASK_PRODUCT;

const VIDEO_REPLY =
  "Por aquí no puedo ver videos 🙏 Mándame una *foto o captura* de lo que buscas (también sirve una captura de nuestro Instagram) y te digo si lo tenemos.";
const AUDIO_REPLY = "No logré escuchar bien tu audio 🙏 Me lo repites o me escribes lo que necesitas? También puedes mandarme una *foto* de lo que buscas.";

const paymentLabel = (method: BotState["paymentMethod"]) =>
  method === "card" ? `Tarjeta (link de Payphone, +${CARD_SURCHARGE_LABEL})` : method === "transfer" ? "Transferencia bancaria" : "Por definir";

export const cartTotal = (cart: CartLine[]) => Math.round(cart.reduce((sum, line) => sum + line.price * line.quantity, 0) * 100) / 100;

const cartLines = (cart: CartLine[]) =>
  cart.map((line) => `• ${line.quantity} × ${line.name} — ${money(line.price * line.quantity)}`).join("\n");

export function formatSummary(state: BotState, deps?: BotDeps) {
  const bank = deps ? chosenBank(state, deps) : null;
  return [
    "Así va tu pedido 🛍️✨",
    "",
    cartLines(state.cart),
    `*Total: ${money(cartTotal(state.cart))}*`,
    // Los precios son en efectivo o transferencia; con tarjeta se suma el 8% (9-dic-2026).
    ...(state.paymentMethod === "card" ? [`💳 Con tarjeta: *${money(cardTotal(cartTotal(state.cart)))}* (incluye ${CARD_SURCHARGE_LABEL} por pago con tarjeta)`] : []),
    "",
    `👤 ${state.customerName}`,
    `📧 ${state.customerEmail}`,
    `📍 ${state.address}`,
    `💳 ${paymentLabel(state.paymentMethod)}${state.paymentMethod === "transfer" && bank ? ` · ${bank.bank}` : ""}`,
    "",
    "Lo confirmo? Respóndeme *sí* 💙 o dime qué quieres cambiar",
  ].join("\n");
}

function transferInstructions(order: CreatedOrder, bank: BankDetails) {
  return [
    `Listo, tu pedido *${order.orderNumber}* ya está registrado 🎉💙`,
    "",
    `Transfiere *${money(order.total)}* a esta cuenta 👇`,
    bankText(bank),
    "",
    "Cuando hagas la transferencia, mándame por aquí la *foto del comprobante* 📸 y el equipo la valida enseguida 🙌",
  ].join("\n");
}

function cardInstructions(order: CreatedOrder) {
  return [
    `Listo, tu pedido *${order.orderNumber}* ya está registrado 🎉💙`,
    "",
    `Paga *${money(order.total)}* con tarjeta (incluye ${CARD_SURCHARGE_LABEL} por pago con tarjeta) en este link seguro de Payphone 🔒👇`,
    order.paymentLink,
    "",
    "Cuando termines de pagar, regresa aquí y escríbeme *pagado* ✅ o mándame la captura del pago 📸 y lo confirmo al toque 💙",
  ].join("\n");
}

const STATUS_TEXT: Record<string, string> = {
  pending: "pendiente de pago",
  whatsapp: "registrado, un asesor te contacta",
  paid: "pagado ✅",
  processing: "en preparación 📦",
  shipped: "enviado 🚚",
  delivered: "entregado ✅",
  cancelled: "cancelado",
};

export function orderStatusLine(order: OrderSummary) {
  let status = STATUS_TEXT[order.status] || order.status;
  if (order.source === "transfer" && order.status === "pending") {
    status =
      order.transferStatus === "in_review"
        ? "comprobante en revisión 🔎"
        : order.transferStatus === "rejected"
          ? "comprobante no válido, envíanos uno nuevo"
          : "esperando el comprobante de transferencia";
  }
  const guide = order.status === "shipped" && order.trackingNumber ? ` · guía ${order.carrier ? `${order.carrier} ` : ""}${order.trackingNumber}` : "";
  return `• *${order.orderNumber}* — ${money(order.total)} — ${status}${guide}${order.trackingUrl ? `\n  ${order.trackingUrl}` : ""}`;
}

// ─── Helpers de estado ───────────────────────────────────────────────────────

function addToCart(state: BotState, product: { productId: string; name: string; price: number }, quantity: number) {
  const existing = state.cart.find((line) => line.productId === product.productId);
  if (existing) existing.quantity = Math.min(existing.quantity + quantity, 20);
  else state.cart.push({ ...product, quantity: Math.min(quantity, 20) });
}

const toOption = (product: BotProduct) => ({ productId: product.id, name: product.name, price: product.price });

/** Primer dato que falta para cerrar el pedido. */
function missingStage(state: BotState, deps: BotDeps): Stage {
  if (!state.cart.length) return "idle";
  if (!state.customerName) return "name";
  if (!state.customerEmail) return "email";
  if (!state.address) return "address";
  if (!state.paymentMethod) {
    // Con un solo metodo disponible no se pregunta.
    const hasBanks = deps.banks.length > 0;
    if (deps.cardEnabled && !hasBanks) state.paymentMethod = "card";
    else if (!deps.cardEnabled && hasBanks) state.paymentMethod = "transfer";
    else if (deps.cardEnabled && hasBanks) return "payment";
  }
  if (state.paymentMethod === "transfer" && deps.banks.length && !chosenBank(state, deps)) {
    // Con una sola cuenta activa no se pregunta el banco.
    if (deps.banks.length === 1) state.bankId = deps.banks[0].id;
    else return "bank";
  }
  return "confirm";
}

const NOT_NAME_WORDS = new Set(
  "esta este esa ese estos estas misma mismo mismas igual eso esto aqui ahi otra otro cual cuanto precio quiero necesito tengo tiene tienen busco para por favor gracias ok listo bueno dale resma papel tinta laptop impresora monitor camara asesor persona hola buenas voy camino direccion donde son venden porfa proforma marca ayudeme ayudame pilas lleve hubieran que como cuando local tienda fin semana manana hoy si no buena buen tardes dias noches un una hp epson canon lenovo dell asus acer samsung brother lg apple macbook xerox ricoh toshiba huawei xiaomi".split(" "),
);

const looksLikeName = (text: string) => {
  const value = text.trim();
  // "Está misma", "la de antes", "una hp" (marca en el paso del nombre, chat de oct-14): respuestas que no son un nombre.
  const notName = normalize(value).split(" ").some((word) => NOT_NAME_WORDS.has(word));
  return /^[\p{L}][\p{L}' .-]{1,60}$/u.test(value) && value.split(/\s+/).length <= 5 && !isYes(value) && !isNo(value) && !isGreeting(value) && !notName;
};

/**
 * "le escribe Juan Carlos Pérez de Tecnycomp", "A nombre de Eduardo Usca", "soy Ana Mora":
 * el nombre sin la frase de presentacion ni la empresa (chats reales oct-2026).
 */
export function nameFrom(text: string): string {
  // "Buen día Wilmer Barco.", "Q tal buen día soy Eduardo Arámbulo" (chats reales oct-15): sin el saludo.
  const value = text
    .trim()
    .replace(/[.,!]+$/, "")
    .replace(/^((hola+|ola+|q(ue)? tal|buen(os|as|a)?( (d[ií]as?|tardes?|noches?))?|buen d[ií]a|saludos)([\s,.!]+|$))+/i, "")
    .trim();
  // "Mi nombre es Alberto Bailón le preguntaba…", "Me confirma a qué hora estaría le saluda Jorge Vargas": el nombre en medio del texto.
  const inside = value.match(/\b(?:soy|mi nombre es|me llamo|le saluda|les saluda|te saluda|le escribe)\s+(\p{Lu}[\p{L}']+(?:\s+\p{Lu}[\p{L}']+){0,3})/u);
  if (inside && looksLikeName(inside[1])) return inside[1];
  const intro = value.match(/^(?:le |les |te )?(?:escribe|habla|saluda)\s+(.+)$|^(?:soy|me llamo|mi nombre es|a nombre de|de parte de)\s+(.+)$/i);
  if (!intro) return looksLikeName(value) ? value.replace(/\s+/g, " ") : "";
  // "... de Tecnycomp": la empresa al final (una sola palabra despues de "de").
  const name = (intro[1] || intro[2]).replace(/\s+de\s+\S+$/i, (match, offset, whole) => (whole.split(/\s+/).length >= 4 ? "" : match)).trim();
  return looksLikeName(name) ? name.replace(/\s+/g, " ") : "";
}

/** Aplica los datos que el cliente haya dado en cualquier momento (suelen mandar todo junto). */
function applyCustomerData(state: BotState, extraction: Extraction, message: string, deps: BotDeps) {
  // "pago por Pichincha": transferencia a esa cuenta. Solo si se habla de pago:
  // "Quito, Pichincha" en una direccion es la provincia, no el banco.
  const talksPayment = ["payment", "bank", "confirm"].includes(state.stage) || /transfer|deposit|banco|pag[oa]|cuenta/.test(normalize(message));
  const bank = talksPayment ? detectBank(message, deps.banks, state.stage === "bank") : null;
  if (bank) {
    state.paymentMethod = "transfer";
    state.bankId = bank.id;
  }
  if (extraction.customerName) state.customerName = extraction.customerName;
  const email = extractEmail(message) || extraction.customerEmail;
  if (email) state.customerEmail = email;
  if (extraction.address) state.address = extraction.address;
  if (extraction.paymentMethod && !bank) state.paymentMethod = extraction.paymentMethod;
}

/** Datos del paso actual, con reglas (sirven aunque la IA este caida). */
function applyStageAnswer(state: BotState, message: string, deps: BotDeps): boolean {
  const text = message.trim();
  switch (state.stage) {
    case "name": {
      // "Luis Mora luis@mail.com": el correo ya se guardo, el resto es el nombre.
      const withoutEmail = text.replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "").replace(/[,;]/g, " ").trim();
      if (!state.customerName && looksLikeName(withoutEmail)) state.customerName = withoutEmail.replace(/\s+/g, " ");
      return Boolean(state.customerName);
    }
    case "email":
      return Boolean(state.customerEmail);
    case "address":
      if (!state.address) {
        if (/\bretir/i.test(normalize(text))) state.address = "Retiro en tienda";
        // Ciudades cortas ("Loja", "Quito") tambien valen; una forma de pago no es una direccion.
        else if (text.length >= 3 && /\p{L}/u.test(text) && !isYes(text) && !isNo(text) && !detectPaymentMethod(text)) state.address = text.slice(0, 300);
      }
      return Boolean(state.address);
    case "payment": {
      if (!state.paymentMethod) {
        const choice = extractChoice(text, 2);
        state.paymentMethod = detectPaymentMethod(text) || (choice === 1 ? "card" : choice === 2 ? "transfer" : null);
      }
      if (state.paymentMethod === "transfer" && !deps.banks.length) state.paymentMethod = null;
      if (state.paymentMethod === "card" && !deps.cardEnabled) state.paymentMethod = null;
      return Boolean(state.paymentMethod);
    }
    case "bank": {
      if (!chosenBank(state, deps)) {
        const choice = extractChoice(text, deps.banks.length);
        const bank = choice ? deps.banks[choice - 1] : detectBank(text, deps.banks, true);
        if (bank) state.bankId = bank.id;
      }
      return Boolean(chosenBank(state, deps));
    }
    default:
      return false;
  }
}

/** Nombre de la asistente (configurable con BOT_NAME). */
export const botName = () => (process.env.BOT_NAME || "Mila").trim();

/**
 * Estilo de la marca: en WhatsApp nadie escribe "¿" ni "¡" al inicio, solo el
 * signo final. Se aplica a TODO lo que sale, incluidas las respuestas de la IA.
 */
export const casualMarks = (text: string) => text.replace(/[¿¡]/g, "");

function reply(state: BotState, rawText: string, decision: string, extra: Partial<TurnResult> = {}): TurnResult {
  const text = casualMarks(rawText);
  state.lastQuestion = text.slice(-300);
  // Con el menu a la vista, "1"…"9" elige una opcion del menu.
  state.menuShown = text.includes(MENU_LIST);
  // "Quieres que te pase con un asesor?" -> el "sí" siguiente lo acepta.
  state.offeredHuman = extra.route !== "human" && /(asesor|una persona|un humano|te (conecto|paso))[^?]*\?\s*\S{0,6}\s*$/i.test(text);
  return { state, reply: text, route: "conversation", intent: "conversar", step: state.stage, decision, ...extra };
}

/** Pasa el chat a una persona (el flujo de BuilderBot silencia al bot). */
function toHuman(state: BotState, text: string, decision: string): TurnResult {
  const notifyTeam = !within(state.handoffAt, 30 * 60 * 1000);
  state.handoffAt = new Date().toISOString();
  return reply(state, text, decision, { intent: "dudas", route: "human", notifyTeam });
}

/** Saludo: completo la primera vez del dia; despues, corto (no repetir la presentacion). */
function greet(state: BotState): TurnResult {
  if (within(state.greetedAt, GREETING_MS)) {
    return reply(state, `Hola de nuevo 👋 Te saluda *${botName()}* 🤖, el chatbot de *Megaprinter*.\n\n${ASK_PRODUCT}`, "R9:saludo_corto");
  }
  state.greetedAt = new Date().toISOString();
  return reply(state, `Hola! Te saluda *${botName()}* 🤖, el chatbot de *Megaprinter* y tu agente para lo que necesites. Aquí estoy para ayudarte siempre!\n\n${ASK_PRODUCT}`, "R9:saludo");
}

/** Respuesta y, si hay un pedido a medias, la pregunta del paso pendiente. */
function withPending(state: BotState, deps: BotDeps, text: string, decision: string): TurnResult {
  const pending = state.cart.length && state.stage !== "choosing" && !isTicketStage(state.stage) ? missingStage(state, deps) : "";
  if (!pending || pending === "idle") return reply(state, text, decision);
  state.stage = pending;
  return reply(state, `${text}\n\n${pending === "confirm" ? "Seguimos con tu pedido? 🛍️ Respóndeme *sí* para confirmarlo 💙" : questionFor(pending, deps)}`, decision);
}

/** Producto, accesorio o repuesto que no esta en el catalogo: pasa a un asesor (texto que pidio Johnny, 15-oct). */
const NOT_IN_CATALOG_REPLY = "Perfecto 🙌 Ya te ayudo comunicándote con un asesor para que te brinde la mejor información. En breve te escribe por aquí 💙";
const TECH_WORDS =
  /\b(teclados?|mouse|raton|audifonos?|auriculares?|parlantes?|bocinas?|cables?|cargador(es)?|adaptador(es)?|memorias?|discos?|ssd|usb|pendrive|tablets?|celular(es)?|telefonos?|tv|televisor|proyector(es)?|ups|router|modem|switch|mochilas?|fundas?|forros?|carcasas?|pantallas?|placa|tarjeta (madre|grafica|de video)|procesador(es)?|webcam|camara web|microfonos?|scanner|escaner|toner|tinta|papel|resma|repuestos?|accesorios?|ergonomic\w*|gamer|bateria|baterias)\b/;

const SERVICE_INFO =
  `Claro! 🛠️ Reparamos y damos mantenimiento a impresoras, laptops y PC. En laptops y PC la revisión tiene un costo de *$${REVIEW_PRICE}*; en impresoras el diagnóstico es sin costo. Cuando el técnico tenga el diagnóstico completo, un asesor te confirma los valores de la reparación.`;

const FOLLOW_UP_REPLY =
  "Te paso con una persona del equipo para que revise tu caso 🙌 Ellos tienen el detalle de tu equipo o tu compra y en breve te escriben por aquí 💙";

/**
 * Precio de la revision: el diagnostico es sin costo y el precio lo da el tecnico.
 * Johnny (15-oct): el bot NO da valores de reparaciones ni repuestos; si luego el
 * precio cambia el cliente se confunde ("me dijeron otro valor"). El rango
 * referencial solo queda en el ticket para el equipo.
 */
function servicePriceText(message: string, _catalog: BotProduct[]) {
  const device = inferDevice(message);
  if (hasPaidReview(device)) return PAID_REVIEW_TEXT();
  if (device === "impresora") return "El diagnóstico de la impresora es *sin costo* 🙌 El precio de la reparación te lo confirma un asesor después de que el técnico la revise.";
  return `En laptops y PC la revisión tiene un costo de *$${REVIEW_PRICE}*; en impresoras el diagnóstico es *sin costo* 🙌 Cuando el técnico tenga el diagnóstico completo, un asesor te confirma los valores de la reparación.`;
}

/** Pregunta por lo que falta (o muestra el resumen), con un prefijo opcional. */
function askNext(state: BotState, deps: BotDeps, decision: string, prefix = ""): TurnResult {
  state.stage = missingStage(state, deps);
  const join = (text: string) => (prefix ? `${prefix}\n\n${text}` : text);
  if (state.stage === "idle") return reply(state, join(ASK_PRODUCT), decision);
  if (state.stage === "confirm") return reply(state, join(formatSummary(state, deps)), decision, { route: "confirmOrder" });
  return reply(state, join(questionFor(state.stage, deps)), decision);
}

/**
 * WhatsApp y BuilderBot reconocen la foto por la extension. Varias fotos del
 * catalogo en Cloudinary no la tienen y usan f_auto (webp/avif): se piden en .jpg.
 */
export function whatsappImageUrl(url: string) {
  if (!/^https:\/\/res\.cloudinary\.com\//.test(url)) return url;
  const clean = url.replace(/\/f_auto,/, "/").replace(/,f_auto(?=[,/])/, "").replace(/\/f_auto\//, "/");
  return /\.(jpe?g|png)$/i.test(clean) ? clean : `${clean.replace(/\.(webp|avif|gif)$/i, "")}.jpg`;
}

function showOptions(state: BotState, products: BotProduct[], decision: string, intro?: string, outro = "", keepTicket = false): TurnResult {
  state.options = products.map(toOption);
  state.stage = "choosing";
  state.optionsAt = new Date().toISOString();
  // Solo la lista de tintas guarda la solicitud de suministros (para "cotizar" otra).
  if (!keepTicket) state.ticket = createInitialState().ticket;
  // El catalogo completo es una opcion mas de la lista.
  const list = [...products.map((product, index) => productLine(product, index + 1)), `*${products.length + 1}.* 📚 Ver el catálogo completo`].join("\n");
  const ask = `${products.length === 1 ? "Te lo agrego al pedido? 🛒 Respóndeme *sí* o *1*" : "Cuál te agrego? 🛒 Respóndeme con el número"}\nSi prefieres hablar con una persona, escribe *asesor* 🙋`;
  const images = products
    .map((product, index) => ({ url: whatsappImageUrl(product.imageUrl || ""), caption: productLine(product, index + 1) }))
    .filter((image) => /^https:\/\//.test(image.url));
  return reply(state, `${intro || "Mira estas opciones que tengo para ti 👇✨"}\n\n${list}\n\n${ask}${outro ? `\n\n${outro}` : ""}`, decision, { images });
}

/** Todas las impresoras en fotos, lo que pidio primero; "más" manda el Drive (9-dic-2026). */
function showPrinters(state: BotState, catalog: BotProduct[], decision: string, first: BotProduct[] = [], intro = PRINTERS_INTRO): TurnResult {
  const result = showOptions(state, printerCatalog(catalog, first), decision, intro, PRINTERS_MORE_HINT);
  state.printersShownAt = new Date().toISOString();
  return result;
}

/** Solo saluda ("Hola buenas tardes"): no trae ningun pedido. */
const pureGreeting = (message: string) =>
  !normalize(message).replace(/\b(hola+|ola+|estimad[oa]s?|senor(a|ita)?|amig[oa]s?|muy|que|tal|buen(os|as|a)?|dias?|tardes?|noches?|saludos|hey|bendiciones|como|esta|estas|le|va)\b/g, "").replace(/[^a-z0-9]/g, "");

const PRINTER_WORDS = /\b(impresoras?|multifuncion(al|ales)?|plotter)\b/;

const printersRecent = (state: BotState) => Boolean(state.printersShownAt) && within(state.printersShownAt!, PRINTERS_MORE_MS);

/** Datos para transferir: la cuenta del banco que nombro o todas las activas. */
function bankAccountsReply(state: BotState, deps: BotDeps, message: string): TurnResult {
  const askedBank = detectBank(message, deps.banks);
  const accounts = askedBank ? [askedBank] : deps.banks;
  const order = state.orderNumber ? ` del pedido *${state.orderNumber}*` : "";
  return reply(
    state,
    `Claro! ${askedBank ? "Estos son los datos" : "Estas son nuestras cuentas"} para transferir 🏦\n\n${accounts.map(bankText).join("\n\n")}\n\nCuando transfieras, mándame por aquí la *foto del comprobante*${order} 📸 y el equipo valida tu pago 💙`,
    "R3:datos_cuenta",
  );
}

// ─── Tintas del catalogo ────────────────────────────────────────────────────

const isInk = (product: BotProduct) =>
  product.kind !== "service" && (/\b(tintas?|suministros?)\b/.test(normalize(product.category)) || /^tintas?\b/.test(normalize(product.name)));

/** Pide tinta o botellas (no toner, cartuchos, papel ni repuestos, que se cotizan). */
const asksInk = (normalized: string) =>
  /\b(tintas?|botellas?|suministros?)\b/.test(normalized) && !/\b(toner|cartuchos?|papel|cinta|repuestos?|consumibles?)\b/.test(normalized) && !PARTS.test(normalized);

/**
 * Antes cualquier "tinta" iba directo a un ticket "por cotizar" aunque hubiera
 * tintas en stock (ST-00009, oct-2026). Ahora se ofrecen las del catalogo y,
 * si no esta la que busca, escribe *cotizar* y se registra la solicitud.
 */
async function offerInks(state: BotState, deps: BotDeps, message: string, decision: string): Promise<TurnResult | null> {
  const inks = (await deps.loadCatalog()).filter(isInk).sort((a, b) => a.price - b.price);
  if (!inks.length) return null;
  const matches = message ? searchProducts(inks, message, 8) : [];
  // Codigo que nombro el cliente ("748xxl", "T544") y no esta en ninguna tinta.
  const missing = normalize(message)
    .split(" ")
    .find((word) => /\d/.test(word) && word.length >= 3 && !inks.some((ink) => normalize(`${ink.name} ${ink.specs} ${ink.description}`).includes(word)));
  const exact = matches.length > 0 && matches.length < inks.length;
  const intro = exact
    ? "Sí tenemos! 🧴 Estas tintas originales te sirven 👇"
    : missing
      ? `No tengo la *${missing.toUpperCase()}* en el catálogo 🙈 Estas son las tintas originales que sí tenemos en stock 👇`
      : "Estas son las tintas originales que tenemos en stock 🧴👇";
  startTicket(state, "suministros", message);
  const link = `${deps.storeUrl}/products?category=${slugify(inks[0].category)}`;
  const outro = `Míralas con foto y compatibilidad aquí 👉 ${link}\nSi necesitas otra (otro modelo, tóner o cartucho), escríbeme *cotizar* y un asesor te la consigue 📝`;
  return showOptions(state, exact ? matches : inks.slice(0, 8), decision, intro, outro, true);
}

/** Respuesta segun lo que dijo Payphone del pago con tarjeta ("pagado" o captura del pago). */
function cardCheckReply(state: BotState, check: CardCheck): TurnResult {
  const extra = { intent: "consultar_pedido" as const, orderNumber: check.orderNumber, paymentMethod: "card" as const, total: check.total };
  if (check.outcome === "paid_now" || check.outcome === "already_paid") {
    return reply(
      state,
      `Listo! ✅ Tu pago de *${money(check.total)}* del pedido *${check.orderNumber}* está confirmado 💙 Te llega la confirmación a tu correo y el equipo te escribe para coordinar la entrega 🚚✨`,
      check.outcome === "paid_now" ? "R3:pago_confirmado" : "R3:pago_ya_confirmado",
      extra,
    );
  }
  if (check.outcome === "rejected") {
    return reply(
      state,
      `Uy, el pago del pedido *${check.orderNumber}* salió rechazado 😕 Puedes intentarlo otra vez con otra tarjeta aquí 👇\n${check.paymentLink}\n\nSi prefieres, también puedes pagar por *transferencia* 🏦`,
      "R3:pago_rechazado",
      extra,
    );
  }
  if (check.outcome === "mismatch") {
    return reply(state, `Recibimos un pago para el pedido *${check.orderNumber}*, pero el monto no coincide 🤔 Te paso con una persona del equipo para revisarlo 🙌`, "R3:pago_monto_distinto", {
      ...extra,
      intent: "dudas",
      route: "human",
    });
  }
  return reply(
    state,
    `Todavía no me aparece el pago del pedido *${check.orderNumber}* 🤔 Si ya lo hiciste, dame un minutito y escríbeme *pagado* otra vez. Si aún no, aquí tienes tu link seguro 👇\n${check.paymentLink}`,
    check.outcome === "error" ? "R3:pago_error_verificando" : "R3:pago_pendiente",
    extra,
  );
}

// ─── Tickets de servicio tecnico y suministros ──────────────────────────────

const ISSUE_EXAMPLES: Record<string, string> = {
  impresora: "no imprime, sale con rayas, se atasca el papel",
  laptop: "no enciende, está lenta, se calienta",
  pc: "no enciende, está lenta, tiene virus",
};

const TICKET_STAGES: Stage[] = ["ticket_name", "ticket_device", "ticket_option", "ticket_issue", "ticket_confirm"];
const isTicketStage = (stage: Stage) => TICKET_STAGES.includes(stage);

const FILLER = new Set(
  "hola buenas buenos dias tardes noches necesito quiero busco servicio soporte tecnico tecnica suministro suministros ayuda ayudar ayudan por favor porfa para mi mis el la los las de del con un una que me se y o tengo hay esta es un su sus al".split(" "),
);
const DEVICE_WORDS = new Set(DEVICES.flatMap((device) => device.words as readonly string[]));

const ISSUE_WORDS = /\b(imprime|rayas?|atasca|enciende|prende|lenta|lento|calienta|pantalla|error|ruido|mancha|manchas|colores?|virus|bisagra|disco|bateria|ram|teclado|wifi|carga|apaga|reinicia|traba|cuelga|luces|parpadea|rodillo|cabezal|imagen|graba)\b/;
const describesIssue = (text: string) => wantsService(text) || ISSUE_WORDS.test(normalize(text));

/** Cuenta una falla concreta (no "me interesa el servicio tecnico, más info"). */
const ISSUE_DETAIL = /\b(no (imprime|enciende|prende|carga|funciona|detecta|reconoce|sale|vota|bota|da|jala|agarra|lee|arranca)|dan(o|ad[oa])|roto|rota|rajad[oa]|quebrad[oa]|falla|problemas?|virus|cambio de|cambiar|formate\w*|mantenimiento|limpieza|se apaga|se reinicia|se calienta|se traba|lent[oa]|ruido|rayas?|manchas?|corto|mojad[oa]|liquido|memoria|disco|solido|pantalla|bisagra|teclado|bateria|carcasa|pin de carga|placa|tarjeta madre|no vale|no sirve|dejo de)\b/;

/** Quedan al menos 2 palabras que no son saludo, relleno ni el nombre del equipo (sirve para suministros: "toner magenta Xerox 6515"). */
function describesNeed(message: string) {
  return normalize(message).split(" ").filter((word) => word && !FILLER.has(word) && !DEVICE_WORDS.has(word)).length >= 2;
}

/** Servicio tecnico: ademas cuenta una falla concreta. */
function describesProblem(message: string) {
  const value = normalize(message);
  return describesNeed(message) && (ISSUE_WORDS.test(value) || ISSUE_DETAIL.test(value));
}

export const PARTS_TAG = "Cotización de repuestos";

/** Formulario oficial de garantia de Canon (PIXMA serie G, Bolivia y Ecuador). */
export const CANON_WARRANTY_URL =
  "https://encuestaclacanon.com/encuesta-canon-latin-america-group-bolivia-y-ecuador/pixma-serie-g-bolivia-y-ecuador/encuesta-pixma-serie-g-bolivia-y-ecuador/";

/** Piezas de laptop/PC que se cambian o se cotizan sueltas. */
const SWAP_PARTS: Array<{ label: string; words: RegExp }> = [
  { label: "pantalla", words: /pantallas?|display|lcd|touch/ },
  { label: "teclado", words: /teclados?/ },
  { label: "batería", words: /baterias?|pila/ },
  { label: "bisagras", words: /bisagras?/ },
  { label: "cargador", words: /cargador(es)?|adaptador(es)?/ },
  { label: "disco", words: /disco( solido| duro)?|ssd/ },
  { label: "memoria RAM", words: /memorias?( ram)?|ram/ },
  { label: "ventilador", words: /ventilador(es)?|fan/ },
  { label: "pin de carga", words: /pin de carga|puerto de carga/ },
  { label: "carcasa", words: /carcasa|tapa/ },
];

/**
 * "Cambio de pantalla de una Dell", "una pantalla para mi laptop", "necesito
 * una batería": pide cambiar o conseguir una pieza (no cuenta una falla como
 * "la pantalla sale verde"). Devuelve la pieza o "".
 */
export function partRequest(text: string) {
  const value = normalize(text);
  for (const part of SWAP_PARTS) {
    const word = part.words.source;
    const asks = new RegExp(
      `\\b(cambi(o|ar|en|an|ame)|reemplaz\\w*|repuesto|cotiza\\w*|necesito|busco|quiero|venden|tienen|hay|una?|nuevas?|nuevos?|otra?|solo)( de| del| para)?( la| el| las| los| una| un| mi)?\\s+(${word})\\b`,
    );
    if (asks.test(value)) return part.label;
  }
  return "";
}

/**
 * Pide repuestos ("tienen repuestos de Mac?", "respuesta de Mac" por error de tipeo, "piezas para Lenovo").
 * Va directo a la cotizacion de repuesto, sin la lista de equipos (chat real 17-oct).
 */
const BRAND_LABELS: Array<[RegExp, string]> = [
  [/\b(mac|macbook|imac|apple)\b/, "Mac"],
  [/\bdell\b/, "Dell"],
  [/\blenovo\b/, "Lenovo"],
  [/\basus\b/, "Asus"],
  [/\bacer\b/, "Acer"],
  [/\bhp\b/, "HP"],
  [/\btoshiba\b/, "Toshiba"],
  [/\bhuawei\b/, "Huawei"],
  [/\bsamsung\b/, "Samsung"],
  [/\bmsi\b/, "MSI"],
  [/\bepson\b/, "Epson"],
  [/\bcanon\b/, "Canon"],
  [/\bbrother\b/, "Brother"],
];
export const brandIn = (text: string) => BRAND_LABELS.find(([pattern]) => pattern.test(normalize(text)))?.[1] || "";

export function asksPartsQuote(text: string) {
  const value = normalize(text);
  if (/\b(repuestos?|piezas?|partes) (de|para|del)\b/.test(value) || /\b(cotiza\w* (un |el |de )?repuesto|venden repuestos|tienen repuestos)\b/.test(value)) return true;
  // "respuesta de Mac": error de tipeo de "repuesto" (solo con marca o equipo despues).
  return /\brespuestas? (de|para) (la |el |una |un |mi )?(mac|macbook|imac|apple|laptop|computadora|pc|impresora|dell|lenovo|asus|acer|hp|toshiba|huawei|samsung|msi|epson|canon|brother)\b/.test(value);
}

/** Marca de laptop + pieza de laptop: es una laptop aunque no lo diga ("pantalla de una Dell"). */
const LAPTOP_BRANDS = /\b(dell|lenovo|asus|acer|toshiba|hp|huawei|msi|macbook|mac|apple|samsung|vaio|thinkpad|ideapad|vivobook|inspiron|latitude|pavilion|aspire)\b/;
const LAPTOP_PART_WORDS = /\b(pantallas?|display|teclados?|baterias?|bisagras?|cargador(es)?|touchpad|pin de carga|carcasa)\b/;

/** Servicio o repuesto de una laptop: hace falta el modelo exacto de la etiqueta. */
function isLaptopTicket(state: BotState) {
  if (state.ticket.device === "laptop") return true;
  const value = normalize(`${state.ticket.issue} ${state.ticket.photoNote || ""}`);
  return state.ticket.tag === PARTS_TAG && (LAPTOP_BRANDS.test(value) || /\b(laptops?|portatil|notebook)\b/.test(value));
}

export function inferDevice(text: string): string {
  const direct = detectDevice(text);
  if (direct) return direct;
  const value = normalize(text);
  return LAPTOP_BRANDS.test(value) && LAPTOP_PART_WORDS.test(value) ? "laptop" : "";
}

function startTicket(state: BotState, type: "servicio_tecnico" | "suministros", message: string) {
  const device = type === "servicio_tecnico" ? inferDevice(message) : "";
  const part = type === "servicio_tecnico" ? partRequest(message) : "";
  // Si el mensaje ya cuenta el problema ("mi impresora no imprime"), se usa como descripcion.
  // "necesito servicio tecnico para mi impresora" no cuenta ningun problema.
  const issue = (type === "suministros" ? describesNeed(message) : describesProblem(message)) ? message.trim().slice(0, 500) : "";
  state.ticket = { type, device, issue, stageBefore: isTicketStage(state.stage) ? state.ticket.stageBefore : state.stage, ...(part ? { part } : {}) };
  // Suministros que son repuestos (cargador, batería, pantalla…): etiqueta automatica.
  if (type === "suministros" && (PARTS.test(normalize(message)) || partRequest(message))) state.ticket.tag = PARTS_TAG;
}

/**
 * Orden: equipo → problema → nombre. Antes el nombre iba primero y era un muro:
 * 42 clientes del anuncio de servicio tecnico se fueron justo cuando se les pidio
 * (chats reales 9-15 oct). Si no da el nombre en 2 intentos, se registra igual.
 */
function ticketMissing(state: BotState): Stage {
  if (state.ticket.type === "servicio_tecnico" && !state.ticket.device) return "ticket_device";
  // Pidio cambiar una pieza: cambio en el taller o solo cotizar el repuesto (Ramiro Cevallos, 16-oct).
  if (state.ticket.type === "servicio_tecnico" && state.ticket.part && !state.ticket.mode) return "ticket_option";
  if (!state.ticket.issue) return "ticket_issue";
  if (!state.customerName && !state.ticket.nameSkipped) return "ticket_name";
  return "ticket_confirm";
}

function ticketSummary(state: BotState, deps: BotDeps, catalog: BotProduct[]) {
  if (state.ticket.type === "suministros") {
    const parts = state.ticket.tag === PARTS_TAG;
    return [
      parts ? "Perfecto, armé tu cotización 🔧" : "Perfecto, armé tu solicitud 🧴",
      "",
      parts ? `🧾 *${PARTS_TAG}*` : "🧾 *Suministros*",
      `📝 Necesitas: ${state.ticket.issue}`,
      ...(state.customerName ? [`👤 ${state.customerName}`] : []),
      parts ? "💲 Te cotizamos el repuesto original o compatible según la marca y el modelo" : "💲 Te cotizamos según la marca y el modelo",
      "",
      "La registro y te paso con un asesor? Respóndeme *sí* ✅",
    ].join("\n");
  }
  return [
    "Perfecto, armé tu solicitud 🛠️",
    "",
    "🧾 *Servicio técnico*",
    `${deviceEmoji(state.ticket.device)} Equipo: ${deviceLabel(state.ticket.device)}`,
    `📝 Problema: ${state.ticket.issue}`,
    ...(state.customerName ? [`👤 ${state.customerName}`] : []),
    hasPaidReview(state.ticket.device)
      ? `_La revisión tiene un costo de $${REVIEW_PRICE}; cuando el técnico tenga el diagnóstico completo, un asesor te confirma los valores de la reparación._`
      : "_El diagnóstico es sin costo; el precio te lo confirma un asesor después de revisar el equipo._",
    "",
    "La registro y te paso con un asesor? Respóndeme *sí* ✅",
  ].join("\n");
}

async function askTicketNext(state: BotState, deps: BotDeps, decision: string, prefix = ""): Promise<TurnResult> {
  state.stage = ticketMissing(state);
  const join = (text: string) => (prefix ? `${prefix}\n\n${text}` : text);
  if (state.stage === "ticket_name") return reply(state, join("Ya casi 🙌 A nombre de quién la registro? Pásame tu nombre y apellido 😊"), decision);
  if (state.stage === "ticket_device") {
    const list = DEVICES.map((device, index) => `*${index + 1}.* ${device.emoji} ${device.label}`).join("\n");
    return reply(state, join(`Con qué equipo te ayudamos? 🛠️\n${list}`), decision);
  }
  if (state.stage === "ticket_option") {
    const part = state.ticket.part || "pieza";
    const equipo = `tu ${deviceLabel(state.ticket.device).toLowerCase()}`;
    return reply(
      state,
      join(
        [
          `Para la ${part} de ${equipo} tengo dos opciones 👇`,
          `*1.* 🛠️ Cambio en nuestro taller: conseguimos la ${part} y la instalamos (la revisión cuesta $${REVIEW_PRICE})`,
          `*2.* 🧾 Cotización de repuesto: te cotizamos solo la ${part}`,
          "",
          "Cuál prefieres? Respóndeme *1* o *2*",
        ].join("\n"),
      ),
      decision,
    );
  }
  if (state.stage === "ticket_issue") {
    return reply(
      state,
      join(
        state.ticket.tag === PARTS_TAG && !state.ticket.issue
          ? "Qué repuesto necesitas? 🔧 Cuéntame la pieza (pantalla, batería, teclado, cargador, cabezal…) y la marca y modelo de tu equipo. Si quieres, mándame una foto 📸"
          : state.ticket.type === "suministros"
          ? "Qué suministro necesitas? 🧴 Cuéntame la marca y el modelo de tu impresora y qué buscas (tinta, tóner, cartucho, papel)"
          : `Cuéntame más o menos qué problema tiene tu ${deviceLabel(state.ticket.device).toLowerCase()} 📝 (por ejemplo: ${ISSUE_EXAMPLES[state.ticket.device] || "no enciende, falla al usarlo"})`,
      ),
      decision,
    );
  }
  return reply(state, join(ticketSummary(state, deps, await deps.loadCatalog())), decision);
}

/** Respuesta a un paso del ticket. Devuelve null si el mensaje no es para el ticket. */
async function handleTicketStep(state: BotState, message: string, deps: BotDeps): Promise<TurnResult | null> {
  const text = message.trim();
  if (wantsCancel(text) || /^(cancelar|olvidalo|ya no)$/i.test(normalize(text))) {
    state.stage = state.ticket.stageBefore === "ordered" ? "idle" : state.ticket.stageBefore || "idle";
    state.ticket = createInitialState().ticket;
    return reply(state, "Listo, cancelé la solicitud 👍 Si necesitas algo más, aquí estoy 😊", "R10:ticket_cancelado");
  }
  const leaveTicket = () => {
    state.stage = state.ticket.stageBefore === "ordered" ? "idle" : state.ticket.stageBefore || "idle";
    state.ticket = createInitialState().ticket;
  };
  // "No prende", "No vota imagen" es el problema, no un "no" (chats reales oct-15: cancelaba el ticket).
  const saysNo = state.stage !== "ticket_issue" && !describesIssue(text) && !ISSUE_DETAIL.test(normalize(text)) && isShortNo(text);
  if (saysNo || /\b(cambio de tema|solo (es )?una consulta|ya no|eso no|de eso no|no gracias|no por ahora)\b/.test(normalize(text))) {
    leaveTicket();
    return reply(state, "Listo, no la registro 👍 Si después necesitas el servicio, aquí estoy. Te ayudo con algo más? 😊", "R10:ticket_cancelado");
  }
  // "que precio tiene la revision?" en medio del ticket: se responde y se sigue.
  // En las dos opciones (taller o repuesto) "precio" o "cuánto" eligen cotizar: no salen del ticket.
  const choosingOption = state.stage === "ticket_option";
  if (!choosingOption && (asksServicePrice(text) || (state.ticket.type === "servicio_tecnico" && /^(que |cual es el |y el )?(precio|costo|cuanto)( tiene| es| cuesta| cobran)?\??$/.test(normalize(text))))) {
    return askTicketNext(state, deps, "R10:ticket_precio", servicePriceText(`${state.ticket.device} ${text}`, await deps.loadCatalog()));
  }
  // Precio de un producto ("precio de la impresora L3350"): se deja el ticket y se atiende normal.
  if (!choosingOption && /\b(precio|cuanto cuesta|cuanto vale)\b/.test(normalize(text))) {
    leaveTicket();
    return null;
  }
  if (state.stage === "ticket_name") {
    const name = nameFrom(text);
    if (!name) {
      if (/\b(ya me (estan|esta) atendiendo|otro numero)\b/.test(normalize(text))) {
        leaveTicket();
        return toHuman(state, "Te paso con una persona del equipo para que te ayude directamente 🙌 En breve te escribe por aquí 💙", "R10:ticket_a_asesor");
      }
      // Cuenta algo mas del problema en vez del nombre: se anota.
      if (describesIssue(text) || ISSUE_DETAIL.test(normalize(text))) state.ticket.issue = `${state.ticket.issue}. ${text}`.slice(0, 500);
      // Sin nombre al segundo intento se registra igual (el asesor ve el telefono): nada de preguntar en bucle.
      state.ticket.nameTries = (state.ticket.nameTries || 0) + 1;
      if (state.ticket.nameTries >= 2) {
        state.ticket.nameSkipped = true;
        return askTicketNext(state, deps, "R10:ticket_sin_nombre");
      }
      return reply(state, isYes(text) ? "Perfecto 😊 Para registrarla, me pasas tu nombre y apellido?" : "Anotado 📝 Y a nombre de quién la registro? Solo tu nombre y apellido 😊", "R10:ticket_nombre_invalido");
    }
    state.customerName = name;
    return askTicketNext(state, deps, "R10:ticket_nombre");
  }
  if (state.stage === "ticket_device") {
    const choice = extractChoice(text, DEVICES.length);
    const unsupported = choice ? "" : unsupportedDevice(text);
    if (unsupported) {
      state.stage = state.ticket.stageBefore || "idle";
      state.ticket = { type: "", device: "", issue: "", stageBefore: "idle" };
      return reply(state, NO_SERVICE_REPLY(unsupported), "R10:servicio_no_ofrecido");
    }
    // "Para fin de semana", "?", "Mmm, entiendo": no es un equipo; se pregunta una vez mas (chats reales oct-15).
    if (!choice && !inferDevice(text) && !(state.ticket.deviceTries || 0)) {
      state.ticket.deviceTries = 1;
      if (describesIssue(text) || ISSUE_DETAIL.test(normalize(text))) state.ticket.issue = text.slice(0, 500);
      return askTicketNext(state, deps, "R10:ticket_equipo_no_entendido", "Para anotarlo bien 🙌");
    }
    state.ticket.device = choice ? DEVICES[choice - 1].key : inferDevice(text) || text.slice(0, 60);
    if (!state.ticket.issue && detectDevice(text) && describesProblem(text)) state.ticket.issue = text.slice(0, 500);
    return askTicketNext(state, deps, "R10:ticket_equipo", hasPaidReview(state.ticket.device) ? PAID_REVIEW_TEXT() : "");
  }
  if (state.stage === "ticket_option") {
    const value = normalize(text);
    const choice = extractChoice(text, 2);
    const wantsQuote = choice === 2 || /\b(cotiza\w*|repuesto|solo (la|el|las|los)?|precio|cuanto|la compro|comprar|la instalo|yo la cambio)\b/.test(value);
    const wantsShop = choice === 1 || /\b(taller|instal\w*|cambi\w*|repar\w*|arregl\w*|ustedes|llevo|dejar|la primera)\b/.test(value);
    if (wantsQuote && !(wantsShop && choice !== 2)) {
      const part = state.ticket.part || "repuesto";
      const brand = normalize(state.ticket.issue).match(LAPTOP_BRANDS)?.[1] || "";
      state.ticket = {
        ...state.ticket,
        type: "suministros",
        mode: "repuesto",
        tag: PARTS_TAG,
        issue: `${part.charAt(0).toUpperCase()}${part.slice(1)} para ${deviceLabel(state.ticket.device).toLowerCase()}${brand ? ` ${brand.charAt(0).toUpperCase()}${brand.slice(1)}` : ""}${state.ticket.issue ? ` (${state.ticket.issue})` : ""}`.slice(0, 500),
      };
      return askTicketNext(state, deps, "R10:ticket_cotizar_repuesto", `Dale! Te cotizamos el repuesto 🔧 ${state.ticket.device === "laptop" ? LAPTOP_LABEL_HINT : "Si tienes el modelo exacto (sale en la etiqueta de abajo del equipo), mándamelo o envíame una foto 📸"}`);
    }
    if (wantsShop) {
      state.ticket.mode = "taller";
      if (!state.ticket.issue) state.ticket.issue = `Cambio de ${state.ticket.part}`;
      return askTicketNext(state, deps, "R10:ticket_cambio_taller", "Perfecto, lo hacemos en el taller 🛠️");
    }
    // No se entendio: se pregunta una vez mas y luego se sigue como cambio en taller (lo afina el asesor).
    state.ticket.optionTries = (state.ticket.optionTries || 0) + 1;
    if (state.ticket.optionTries >= 2) {
      state.ticket.mode = "taller";
      if (!state.ticket.issue) state.ticket.issue = `Cambio de ${state.ticket.part}. ${text}`.slice(0, 500);
      return askTicketNext(state, deps, "R10:ticket_opcion_por_defecto");
    }
    return askTicketNext(state, deps, "R10:ticket_opcion_no_entendida", "Para ayudarte bien 🙌");
  }
  if (state.stage === "ticket_issue") {
    if (text.length < 3) return askTicketNext(state, deps, "R10:ticket_detalle_corto");
    // "Cual es el número?": una pregunta, no el problema del equipo.
    if (/\?\s*$/.test(text) && !describesIssue(text) && normalize(text).split(" ").length <= 6) {
      return askTicketNext(state, deps, "R10:ticket_pregunta", "Eso te lo confirma una persona del equipo apenas registre tu solicitud 🙌");
    }
    state.ticket.issue = [text, state.ticket.photoNote].filter(Boolean).join(". ").slice(0, 500);
    return askTicketNext(state, deps, "R10:ticket_detalle");
  }
  if (state.stage === "ticket_confirm") {
    if (isYes(text)) {
      const catalog = await deps.loadCatalog();
      const estimate = state.ticket.type === "servicio_tecnico" ? estimateService(state.ticket.device, state.ticket.issue, catalog) : null;
      const { ticketNumber } = await deps.createTicket({
        type: state.ticket.type as "servicio_tecnico" | "suministros",
        customerName: state.customerName || "Cliente de WhatsApp",
        device: state.ticket.device,
        issue: state.ticket.issue,
        estimate,
        tags: state.ticket.tag ? [state.ticket.tag] : [],
        photos: state.ticket.photos || [],
      });
      const kind = state.ticket.tag === PARTS_TAG ? "cotización de repuesto" : state.ticket.type === "suministros" ? "solicitud de suministros" : "ticket de servicio técnico";
      const labelHint = isLaptopTicket(state) && !state.ticket.photos?.length ? `\n\n${LAPTOP_LABEL_HINT}` : "";
      state.stage = "idle";
      state.ticket = createInitialState().ticket;
      return toHuman(state, `Listo! ✅ Tu ${kind} *${ticketNumber}* quedó registrado 🙌${labelHint}\n\nEn breve un asesor tomará el chat para ayudarte 💙`, "R10:ticket_creado");
    }
    // Solo se agrega al ticket lo que cuenta del problema ("tambien se calienta").
    // Otra cosa ("voy a su local", "precio de la L3350") deja el ticket y se atiende normal:
    // en produccion todo se pegaba al problema y el cliente no podia salir del resumen.
    if (describesIssue(text)) {
      state.ticket.issue = `${state.ticket.issue}. ${text}`.slice(0, 500);
      return askTicketNext(state, deps, "R10:ticket_mas_detalle", "Anotado 📝");
    }
    leaveTicket();
    return null;
  }
  return null;
}

// ─── Turno ───────────────────────────────────────────────────────────────────

export async function handleTurn(previous: BotState, input: TurnInput, deps: BotDeps): Promise<TurnResult> {
  const state: BotState = JSON.parse(JSON.stringify({ ...createInitialState(), ...previous }));
  const message = input.message.trim();

  // Lista vieja (o sin fecha, de antes de este cambio): ya no esta a la vista, no se pide "el numero de la opcion".
  // Sin fecha (sesiones de antes): sigue a la vista solo si el ultimo mensaje de Mila mostraba la lista numerada.
  const listGone = state.optionsAt ? !within(state.optionsAt, OPTIONS_MS) : !/\*\d+\.\*/.test(state.lastQuestion || "");
  if (state.stage === "choosing" && listGone) {
    state.options = [];
    state.stage = state.cart.length ? missingStage(state, deps) : "idle";
    delete state.photoMatchId;
  }

  // R1: comprobante de transferencia (imagen o PDF).
  if (input.mediaUrl) {
    const outcome = await deps.receiveReceipt(state.orderId, input.mediaUrl);
    if (outcome.status === "stored") {
      const warning =
        outcome.isReceipt === false
          ? "\n\nOjo: la imagen no parece un comprobante bancario. Si te equivocaste, envíame la foto correcta 🙏"
          : outcome.amountMatches === false && outcome.detectedAmount !== null
            ? `\n\nOjo: leí un monto de ${money(outcome.detectedAmount)} y tu pedido es de ${money(outcome.total)}. Si falta una parte, envíame también ese comprobante.`
            : "";
      return reply(
        state,
        `Gracias! 🙌 Recibí tu comprobante del pedido *${outcome.orderNumber}* 🧾 El equipo lo revisa y te confirmo por aquí apenas se valide el pago 💙${warning}`,
        "R1:comprobante",
        { intent: "comprobante_recibido", route: "receiptReceived", orderNumber: outcome.orderNumber, paymentMethod: "transfer", total: outcome.total },
      );
    }
    // Foto de SU equipo en medio de una solicitud de servicio (pantalla rota, error): no es para comprar
    // (chats reales oct-15: "laptop HP con la pantalla dañada… Cuál te agrego al carrito?").
    // La foto se lee: lo que se ve (pieza, marca, modelo, numero de parte de la etiqueta) entra a la solicitud.
    if (outcome.status === "image" && isTicketStage(state.stage)) {
      const seen = outcome.description.trim();
      if (outcome.photoUrl) state.ticket.photos = [...(state.ticket.photos || []), outcome.photoUrl].slice(-5);
      const parts = state.ticket.tag === PARTS_TAG;
      // Cotizacion de repuesto con la foto del equipo entero: falta saber que pieza (no se adivina).
      const missingPart = parts && state.stage === "ticket_issue" && Boolean(seen) && !partRequest(`una ${seen}`) && !PARTS.test(normalize(seen)) && !LAPTOP_PART_WORDS.test(normalize(seen));
      if (missingPart) {
        state.ticket.photoNote = `Foto: ${seen}`.slice(0, 300);
        return reply(state, `Recibí tu foto 📎 Veo ${seen}. Qué pieza necesitas de ese equipo? 🔧 (pantalla, batería, teclado, cargador, cabezal…)`, "R1:foto_repuesto_sin_pieza");
      }
      if (seen) {
        const note = `Foto: ${seen}`;
        // En el paso del problema la foto ES la respuesta ("esto necesito"); en otros pasos se suma al detalle.
        if (state.stage === "ticket_issue" || !state.ticket.issue) state.ticket.issue = note.slice(0, 500);
        else state.ticket.issue = `${state.ticket.issue}. ${note}`.slice(0, 500);
      }
      const intro = seen
        ? `Recibí tu foto 📎 Veo ${seen.replace(/^(un|una|el|la)\s/i, (article) => article.toLowerCase())}. ${parts ? "La uso para cotizar el repuesto exacto 🔧" : "El técnico la revisa junto con tu solicitud."}`
        : "Recibí tu foto 📎 El técnico la revisa junto con tu solicitud.";
      return askTicketNext(state, deps, "R1:foto_del_ticket", intro);
    }
    if (outcome.status === "image") state.lastImage = { description: outcome.description, searchQuery: outcome.searchQuery, at: new Date().toISOString() };
    // La IA dijo "otra cosa" pero nombra un equipo que vendemos (laptop en uso, impresora en una oficina): se busca igual.
    if (outcome.status === "image" && outcome.kind === "other" && STORE_ITEMS.test(normalize(outcome.description))) {
      const similar = searchProducts(await deps.loadCatalog(), outcome.searchQuery || outcome.description, 3);
      if (similar.length) return showOptions(state, similar, "R1:foto_producto_parecido", `Veo ${outcome.description} 👀 Estos son los más parecidos que tenemos:`);
    }
    if (outcome.status === "image" && outcome.kind === "product") {
      const catalog = await deps.loadCatalog();
      const byId = new Map(catalog.map((product) => [product.id, product]));
      const matched = outcome.productIds.map((id) => byId.get(id)).filter((product): product is BotProduct => Boolean(product));
      const found = matched.length ? matched : searchProducts(catalog, outcome.searchQuery || outcome.description, 3);
      state.photoMatchId = outcome.photoMatchId || undefined;
      if (found.length && outcome.exactMatch) {
        return showOptions(state, found.slice(0, 1), "R1:foto_producto_exacto", `Sí lo tenemos! 🙌✨ Veo ${outcome.description}:`);
      }
      if (found.length) {
        return showOptions(state, found, "R1:foto_producto_parecido", `Veo ${outcome.description} 👀 Ese modelo exacto no lo tengo en tienda, pero estos son los más parecidos:`);
      }
      return reply(
        state,
        `Veo ${outcome.description} 👀 Ese equipo no lo tenemos en tienda ahora mismo, pero podemos revisar si lo conseguimos. Escribe *asesor* y te cotizan, o dime qué necesitas y te muestro opciones.`,
        "R1:foto_producto_sin_stock",
      );
    }
    // Orden de ingreso del taller, pantalla con error, equipo en reparacion: lo ve una persona.
    if (outcome.status === "image" && /orden|ingreso|servicio|taller|reparaci|error|bootable|factura|garant/i.test(outcome.description)) {
      return toHuman(state, `Recibí tu imagen (${outcome.description}) 📎 ${FOLLOW_UP_REPLY}`, "R1:imagen_caso");
    }
    if (outcome.status === "image") {
      const pending = outcome.pendingOrderNumber
        ? `\n\nSi querías enviar el comprobante del pedido *${outcome.pendingOrderNumber}*, mándame la foto del comprobante de la transferencia.`
        : "";
      return reply(
        state,
        `Recibí tu imagen 📎 Veo ${outcome.description || "algo que no reconozco bien"}. Cuéntame qué necesitas con ella: si buscas ese producto, te digo si lo tenemos; si es sobre un equipo en servicio técnico o un pago, escribe *asesor* y te atiende una persona 🙌${pending}`,
        "R1:imagen",
      );
    }
    if (outcome.status === "video") {
      return reply(state, VIDEO_REPLY, "R1:video");
    }
    if (outcome.status === "audio") {
      return reply(state, AUDIO_REPLY, "R1:audio");
    }
    if (outcome.status === "no_order") {
      // Captura del pago con tarjeta: se verifica con Payphone como un "pagado".
      const check = await deps.checkCardPayment(state.orderId);
      if (check) return cardCheckReply(state, check);
      // Suele ser el pago de una reparacion o de algo que cerro un asesor: lo revisa una persona.
      return toHuman(
        state,
        "Recibí tu comprobante 📎 No lo veo ligado a un pedido de este chat, así que se lo paso a una persona del equipo para que lo valide 🙌 Si es de un pedido de la web, escríbeme también el número (empieza con *MP-*).",
        "R1:comprobante_sin_pedido",
      );
    }
    if (outcome.status === "unsupported") {
      return reply(state, "Ese tipo de archivo no lo puedo abrir 🙏 Mándame una *foto* o *PDF* (comprobante o lo que buscas).", "R1:archivo_no_soportado");
    }
    return reply(state, "Uy, no pude abrir tu archivo ahorita 😕 Me lo reenvías en un momentito? 🙏", "R1:archivo_error");
  }

  if (input.mediaWithoutUrl && !message) {
    if (input.mediaEvent === "video") return reply(state, VIDEO_REPLY, "R0:video_sin_url");
    if (input.mediaEvent === "audio") return reply(state, AUDIO_REPLY, "R0:audio_sin_url");
    return reply(state, "Uy, no logré abrir tu archivo 😕 Me lo reenvías como *foto*? 📸", "R0:media_sin_url");
  }

  // R0: mensaje vacio.
  if (!message) return askNext(state, deps, "R0:mensaje_vacio");

  // R0: no quiere mas mensajes. Se respeta (sin seguimientos) y se lo dice.
  if (wantsOptOut(message) && !(state.stage === "confirm" || state.stage === "choosing")) {
    state.optOut = true;
    return reply(state, "Listo, no te escribo más 🙊💙 Si algún día me necesitas, aquí estoy para ayudarte ✨", "R0:no_escribir");
  }

  // Transparencia: si pregunta si es un bot o una persona, se le dice la verdad.
  // "Eres IA podría por favor atenderme una persona?": pregunta Y pide persona (chat real oct-15).
  if (asksIfBot(message) && /\b(atender(me)?|atienda|quiero hablar|necesito hablar|prefiero (hablar|una persona)|pasame|paseme|comunicar(me)?)\b/.test(normalize(message))) {
    return toHuman(state, `Sí, soy un bot 🤖 Ya te paso con una persona del equipo de *Megaprinter* 🙌 En breve te escribe por aquí 💙`, "R2:humano");
  }
  if (asksIfBot(message)) {
    return reply(
      state,
      `Sí, soy un bot 🤖 Soy *${botName()}*, el bot de *Megaprinter*, y te ayudo con productos, pagos y pedidos las 24 horas 💙 Si prefieres hablar con una persona del equipo, escríbeme *asesor* 🙌`,
      "R2:soy_un_bot",
    );
  }

  const offeredHuman = state.offeredHuman;
  state.offeredHuman = false;
  const menuShown = state.menuShown;
  state.menuShown = false;

  // Menu principal: "1"…"9" con el menu a la vista, o "menú" para verlo.
  // Un numero suelto sin lista a la vista tambien es del menu ("9" para el asesor).
  const bareNumber = state.stage === "idle" && !state.cart.length && /^\d$/.test(message.trim());
  const menuChoice = (menuShown || bareNumber) && !state.options.length ? extractChoice(message, MENU.length) : null;
  if (menuChoice) {
    const item = MENU[menuChoice - 1];
    if (item.key !== "asesor") state.handoffAt = "";
    if (item.key === "asesor") {
      return toHuman(state, "De una! Te paso con una persona del equipo de Megaprinter 🙌 En breve te escribe por aquí 💙", "R2:menu_asesor");
    }
    if (item.key === "suministros") {
      const inks = await offerInks(state, deps, "", "R10:menu_tintas");
      if (inks) return inks;
    }
    if (item.key === "repuestos") {
      startTicket(state, "suministros", "");
      state.ticket.tag = PARTS_TAG;
      return askTicketNext(state, deps, "R10:menu_repuestos", "Claro! Te cotizamos el repuesto 🔧");
    }
    if (item.key === "servicio" || item.key === "suministros") {
      startTicket(state, item.key === "servicio" ? "servicio_tecnico" : "suministros", "");
      return askTicketNext(state, deps, item.key === "servicio" ? "R10:menu_servicio" : "R10:menu_suministros", item.key === "servicio" ? "Claro! Te ayudo con el servicio técnico 🛠️" : "Claro! Te ayudo con los suministros 🧴");
    }
    const catalog = await deps.loadCatalog();
    if (item.key === "catalogo") return reply(state, catalogOverview(catalog, deps.storeUrl), "R5:menu_catalogo", { intent: "menu", route: "catalog" });
    const pattern = "categories" in item ? item.categories : /$^/;
    const products = catalog.filter((product) => product.kind !== "service" && pattern.test(normalize(product.category))).sort((a, b) => a.price - b.price);
    if (products.length && item.key === "impresoras") return showPrinters(state, catalog, "R8:catalogo_impresoras");
    if (products.length) return showOptions(state, products.slice(0, 8), `R5:menu_${item.key}`, `Estas son nuestras ${item.label.replace(/^\S+\s/, "").toLowerCase()} 👇 (de menor a mayor precio)`);
    return reply(state, `Ahora mismo no tengo ${item.label.replace(/^\S+\s/, "").toLowerCase()} en el catálogo 🙈 Escribe *asesor* y una persona te ayuda.`, "R5:menu_vacio");
  }
  if (/^(menu|menú|opciones|inicio|volver)$/i.test(message.replace(/[.!?]/g, "").trim())) {
    state.handoffAt = ""; // "menú" saca el chat del traspaso: vuelve a responder el bot.
    return reply(state, ASK_PRODUCT, "R9:menu");
  }
  const inHandoff = within(state.handoffAt, HANDOFF_MS);
  const midCheckout = state.cart.length > 0 && ["name", "email", "address", "payment", "bank", "confirm"].includes(state.stage);

  // Ya se paso a una persona hace menos de 1 h: el bot no se mete en la charla con el asesor
  // (chats reales oct-15: 34 chats donde Mila respondia lo que el cliente le decia a la asesora,
  // abria tickets o guardaba "Srta. Si acepta transferencia" como equipo). Solo "menú" vuelve al bot.
  if (inHandoff && !wantsTracking(message)) {
    state.options = [];
    if (isTicketStage(state.stage)) state.stage = "idle";
    return reply(state, "Ya le avisé al equipo 🙌 En breve una persona te escribe por aquí 💙 Si mientras tanto quieres seguir conmigo, escríbeme *menú*.", "R2:esperando_asesor", {
      intent: "dudas",
      route: "human",
    });
  }

  // R2: pedir una persona, o "sí" cuando el bot ofrecio un asesor.
  // Garantia de una Canon: el formulario oficial de Canon y aviso en el panel (antes "garantía" pasaba directo a un asesor).
  if (asksCanonWarranty(message)) {
    if (isTicketStage(state.stage)) state.ticket = createInitialState().ticket;
    state.stage = state.cart.length ? missingStage(state, deps) : "idle";
    state.options = [];
    return reply(
      state,
      `Claro! 🙌 Para activar la garantía de tu impresora Canon, regístrala en el formulario oficial de Canon aquí 👇\n${CANON_WARRANTY_URL}\n\nYa le avisé al equipo para que te acompañe con el proceso 💙 Si tu impresora tiene alguna falla, cuéntame qué le pasa y te ayudo 🛠️`,
      "R11:garantia_canon",
      {
        intent: "dudas",
        alert: { type: "warranty_canon", title: `🧾 Garantía Canon: ${state.customerName || "cliente de WhatsApp"}`, body: `Se le envió el formulario de garantía de Canon. Dijo: "${message.slice(0, 200)}"` },
      },
    );
  }
  if (wantsHuman(message) || (offeredHuman && isYes(message))) {
    const contact = deps.supportPhone ? ` También puedes escribir directo al ${deps.supportPhone}.` : "";
    return toHuman(state, `Claro! Te paso con una persona real del equipo de Megaprinter 🙌💙 En un ratito te escribe por aquí.${contact}`, offeredHuman && !wantsHuman(message) ? "R2:acepta_asesor" : "R2:humano");
  }

  // Mensajes en ingles (proveedores que ofrecen productos): los ve una persona.
  if (looksEnglish(message) && !midCheckout) {
    return toHuman(state, "Thanks for your message! A member of the Megaprinter team will review it and reply here 🙌\n\nGracias por escribir! Una persona del equipo lo revisa y te responde por aquí 💙", "R2:ingles");
  }
  // "Me ayudas con el número?": el bot no tiene otro numero; si hay uno de soporte se da, si no pasa a una persona.
  if (asksContactNumber(message)) {
    if (deps.supportPhone) return reply(state, `Claro! Puedes escribir o llamar al *${deps.supportPhone}* 📞 También te atiendo por aquí 😊`, "R8:numero_contacto");
    return toHuman(state, "Te paso con una persona del equipo para que te dé ese dato 🙌 En breve te escribe por aquí 💙", "R2:numero_contacto");
  }

  // R2: sigue un caso que lleva una persona (equipo en el taller, "me confirma", "alguna novedad").
  if (!midCheckout && followsUpCase(message)) {
    return toHuman(state, FOLLOW_UP_REPLY, "R2:seguimiento_caso");
  }
  if (!midCheckout && coordinatesVisit(message)) {
    return toHuman(state, "Perfecto! 🙌 Le aviso al equipo para que te atienda y coordine contigo. En breve te escriben por aquí 💙", "R2:coordinar_visita");
  }
  // "me quedo con la opcion 1" sin opciones en este chat: se las dio un asesor.
  // "Quiero ese producto" / "cuál hay" despues de una foto: se busca lo que se vio en ella.
  if (state.lastImage && within(state.lastImage.at, LAST_IMAGE_MS) && !state.options.length && !isTicketStage(state.stage) && REFERS_TO_IMAGE.test(normalize(message))) {
    const seen = state.lastImage;
    delete state.lastImage;
    const found = searchProducts(await deps.loadCatalog(), seen.searchQuery || seen.description, 3);
    if (found.length) return showOptions(state, found, "R1:foto_referida", `Claro! Por lo que vi en tu foto (${seen.description}), estos son los que tenemos 👇`);
    return toHuman(state, `Ese equipo (${seen.description}) no lo tengo en el catálogo ahora mismo 🙈 Te paso con un asesor para ver si lo conseguimos 🙌`, "R2:foto_sin_stock");
  }
  if (refersToOption(message) && !state.options.length) {
    return toHuman(state, "Te paso con la persona del equipo que te mostró esas opciones para cerrar tu compra 🙌 En breve te escribe por aquí 💙", "R2:opcion_de_asesor");
  }

  // Saludo con la lista a la vista ("Buen día") y relleno ("ok", "bueno", "Mmm, entiendo"):
  // respuesta corta, sin repetir el menu completo cada vez.
  if (state.stage === "choosing" && isGreeting(message) && normalize(message).split(" ").length <= 3) return greet(state);
  // En "choosing" un "sí" elige la unica opcion (R5), no es relleno.
  if ((state.stage === "idle" || (state.stage === "choosing" && !isYes(message))) && !state.cart.length && isAck(message)) {
    return reply(state, "De una 😊 Aquí estoy para lo que necesites. Si quieres ver las opciones, escríbeme *menú* 💙", "R9:ok");
  }

  // "No tiene eso?", "tienen eso": insiste en algo que el bot no supo darle (Johnny, 15-oct): lo atiende un asesor.
  if (!state.cart.length && /^(y |pero )?(no )?(tiene|tienen|hay|venden) (eso|esto|ese|esa|eso que (le|te) (pedi|dije))\b/.test(normalize(message))) {
    return toHuman(state, NOT_IN_CATALOG_REPLY, "R2:no_esta_en_catalogo");
  }
  // "Cuenta Pichincha", "numero de cuenta": datos para transferir (chat real: el bot no lo entendia).
  if (!state.cart.length && ["idle", "choosing", "ordered"].includes(state.stage) && deps.banks.length) {
    const askedBank = /\b(cuentas?|transfer\w*|deposit\w*|banco)\b/.test(normalize(message)) ? detectBank(message, deps.banks) : null;
    const asksAccounts = /\b(numero de cuenta|numeros de cuenta|datos (bancarios|para (transferir|depositar))|cuentas? (bancarias?|para (transferir|depositar))|a (que|cual) cuenta|donde (transfiero|deposito))\b/.test(normalize(message));
    if (askedBank || asksAccounts) return bankAccountsReply(state, deps, message);
  }

  // Donde queda la tienda y horarios (datos fijos, la IA no los inventa).
  if (asksStoreInfo(message) && state.stage !== "address") {
    const text = asksOnlyHours(message) ? storeHoursText() : storeInfoText();
    // En medio de una solicitud de servicio: se da la direccion y se sigue con lo que faltaba.
    if (isTicketStage(state.stage)) return askTicketNext(state, deps, "R8:tienda", text);
    return withPending(state, deps, text, "R8:tienda");
  }

  // Precio de la revision: se responde y se ofrece registrar la solicitud.
  if (asksServicePrice(message) && !isTicketStage(state.stage)) {
    startTicket(state, "servicio_tecnico", message);
    state.ticket.issue = "";
    return askTicketNext(state, deps, "R10:precio_revision", servicePriceText(message, await deps.loadCatalog()));
  }

  // R10: servicio tecnico y suministros (los atiende un asesor).
  if (isTicketStage(state.stage)) {
    const ticketReply = await handleTicketStep(state, message, deps);
    if (ticketReply) return ticketReply;
  }
  const normalized = normalize(message);
  // "no funciona el link de pago" es del pago, no servicio tecnico.
  const aboutPayment = /\b(link|pago|pagar|tarjeta|transferencia|comprobante|pedido|payphone)\b/.test(normalized);
  // "Cambio de pantalla de una Dell": pieza de laptop/PC que se instala → servicio con las dos opciones (taller o repuesto).
  const partSwap = Boolean(partRequest(message)) && !PARTS.test(normalized) && ["laptop", "pc"].includes(inferDevice(message));
  const serviceAsked = (wantsService(message) || partSwap) && !claimsPaid(message) && !aboutPayment;
  // Monitores, camaras, TV y linea blanca: no se les da servicio tecnico (9-dic-2026).
  const unsupported = claimsPaid(message) || aboutPayment ? "" : asksUnsupportedRepair(message, serviceAsked);
  if (unsupported) {
    state.options = [];
    return reply(state, NO_SERVICE_REPLY(unsupported), "R10:servicio_no_ofrecido");
  }
  // "impresora de tinta continua" es un producto; "tinta para mi Epson" o "toner" son suministros.
  const explicitSupplies = /\b(suministros?|toner|cartuchos?|botellas?|repuestos?|consumibles?)\b/.test(normalized) || PARTS.test(normalized);
  // Con una lista a la vista, un pedido nuevo de varias palabras ("El juego de tintas de la impresora Epson") tambien cuenta (oct-15).
  const newRequest = state.stage !== "choosing" || (normalized.split(" ").length >= 3 && !extractChoice(message, state.options.length + 1));
  const suppliesAsked = !serviceAsked && wantsSupplies(message) && newRequest && (explicitSupplies || !/\b(impresoras?|multifuncion|laptop|monitor|camara)\b/.test(normalized));
  // "Tienen repuestos de Mac?": cotizacion de repuesto conversada, sin menu de equipos.
  if (asksPartsQuote(message) && !aboutPayment && !isTicketStage(state.stage)) {
    startTicket(state, "suministros", message);
    state.ticket.tag = PARTS_TAG;
    state.options = [];
    const part = partRequest(message) || SWAP_PARTS.find((item) => item.words.test(normalized))?.label || "";
    const brand = brandIn(message);
    // Solo la marca ("repuestos de Mac") no dice que pieza: se pregunta.
    state.ticket.issue = part ? message.trim().slice(0, 500) : "";
    if (!part && brand) state.ticket.photoNote = `Repuesto para ${brand}`;
    const intro = brand ? `Sí! Te cotizamos repuestos para tu ${brand} 🔧` : "Sí! Te cotizamos el repuesto 🔧";
    if (!part) {
      state.stage = "ticket_issue";
      return reply(state, `${intro} Qué pieza necesitas? (pantalla, batería, teclado, cargador…) Si sabes el modelo exacto, mejor 🙌 También puedes mandarme una foto 📸`, "R10:repuestos_conversado");
    }
    return askTicketNext(state, deps, "R10:repuestos_conversado", intro);
  }
  if (suppliesAsked && asksInk(normalized)) {
    const inks = await offerInks(state, deps, message, "R10:tintas");
    if (inks) return inks;
  }
  // Con la lista de tintas a la vista: "cotizar", "ninguna" u otro suministro registran la solicitud.
  if (state.stage === "choosing" && state.ticket.type === "suministros" && !extractChoice(message, state.options.length + 1)) {
    const quote = /\b(cotiza\w*|ninguna|ninguno|no esta|no es esa|otra tinta|otro modelo)\b/.test(normalized);
    if (quote || (wantsSupplies(message) && !asksInk(normalized))) {
      state.options = [];
      if (describesNeed(message) && !/^(cotizar|cotizala|cotizamela|ninguna|ninguno)$/.test(normalized)) state.ticket.issue = message.trim().slice(0, 500);
      return askTicketNext(state, deps, "R10:tintas_cotizar", "Dale! Te lo cotizamos 📝");
    }
  }
  if (serviceAsked || suppliesAsked) {
    startTicket(state, serviceAsked ? "servicio_tecnico" : "suministros", message);
    state.options = [];
    // "vi su anuncio y me interesa el servicio técnico, más info?" (108 mensajes del anuncio, oct-2026).
    const wantsInfo = /\b(info|informacion|anuncio|publicacion|me interesa|detalles)\b/.test(normalized);
    const intro = serviceAsked
      ? wantsInfo
        ? SERVICE_INFO
        : serviceIntro(state.ticket.device)
      : "Claro! Te ayudo con los suministros 🧴";
    return askTicketNext(state, deps, serviceAsked ? "R10:servicio_tecnico" : "R10:suministros", intro);
  }

  // "Holaaa tienen impresoras epson": la intencion manda aunque empiece con un saludo; antes
  // salia el menu (chat real 9-dic-2026). Impresoras → todas en fotos, lo que pidio primero.
  const browsing = state.stage === "idle" || (state.stage === "choosing" && !printersRecent(state));
  if (browsing && !state.cart.length && !aboutPayment && PRINTER_WORDS.test(normalized) && !claimsPaid(message) && !wantsTracking(message) && !orderNumberIn(message)) {
    const catalog = await deps.loadCatalog();
    if (catalog.some(isPrinter)) return showPrinters(state, catalog, "R8:catalogo_impresoras", searchProducts(catalog, message).filter(isPrinter));
  }
  if (printersRecent(state) && !state.cart.length && wantsMorePrinters(message) && state.stage !== "choosing") {
    return reply(state, PRINTERS_DRIVE_REPLY, "R8:catalogo_impresoras_drive");
  }

  // R3: "pagado" con un pedido de tarjeta: se verifica con Payphone y se confirma.
  if (claimsPaid(message) && state.paymentMethod !== "transfer") {
    const check = await deps.checkCardPayment(state.orderId);
    if (check) return cardCheckReply(state, check);
  }

  // R3: consultar pedidos (o "ya transferí" con el pedido abierto).
  if (wantsTracking(message) || orderNumberIn(message)) {
    if (state.stage === "ordered" && state.paymentMethod === "transfer" && /transfer|pague|deposit/.test(normalize(message))) {
      return reply(state, "Genial! 🙌 Mándame por aquí la *foto del comprobante* 📸 y el equipo valida tu pago enseguida 💙", "R3:pedir_comprobante", {
        route: "awaitingReceipt",
        orderNumber: state.orderNumber,
        paymentMethod: "transfer",
      });
    }
    const wanted = orderNumberIn(message);
    const orders = await deps.findOrders(wanted ? `MP-${wanted.padStart(5, "0")}` : undefined);
    const awaiting = (order: OrderSummary) => order.source === "transfer" && order.status === "pending" && order.transferStatus !== "in_review";
    // Pedido de la web pagado por transferencia: el cliente da el numero y el comprobante siguiente se guarda en ese pedido.
    if (wanted && orders[0] && awaiting(orders[0])) {
      state.orderId = orders[0].id;
      return reply(state, `Encontré tu pedido *${orders[0].orderNumber}* por ${money(orders[0].total)} 👍 Envíame por aquí la *foto del comprobante* 📸 y el equipo valida tu pago.`, "R3:pedido_por_numero", {
        intent: "consultar_pedido",
        route: "awaitingReceipt",
        orderNumber: orders[0].orderNumber,
        paymentMethod: "transfer",
      });
    }
    if (!orders.length) {
      return reply(state, "No encuentro pedidos con este número de WhatsApp 🤔 Si compraste por la web con otro número, escríbeme tu número de pedido (MP-…) o pídeme un *asesor*.", "R3:sin_pedidos", {
        intent: "consultar_pedido",
        route: "searchOrder",
      });
    }
    const pendingTransfer = orders.find(awaiting);
    const extra = pendingTransfer ? `\n\nPara el pedido *${pendingTransfer.orderNumber}* envíame la foto del comprobante 📸` : "";
    return reply(state, `Estos son tus pedidos:\n\n${orders.slice(0, 3).map(orderStatusLine).join("\n")}${extra}`, "R3:consultar_pedido", {
      intent: "consultar_pedido",
      route: "searchOrder",
      orderNumber: orders[0].orderNumber,
    });
  }

  // R4: cancelar el carrito (antes de crear la orden).
  if (wantsCancel(message) && state.stage !== "ordered" && state.cart.length) {
    state.cart = [];
    state.options = [];
    state.stage = "idle";
    return reply(state, "Listo, vacié tu carrito 🗑️ Si quieres ver otra cosa, cuéntame qué buscas 😊", "R4:vaciar_carrito");
  }

  const catalog = await deps.loadCatalog();
  const byId = new Map(catalog.map((product) => [product.id, product]));

  // Ya vio las impresoras en fotos y pide más: la carpeta de Drive (solo impresoras).
  const printerList = state.options.length > 0 && state.options.every((option) => { const product = byId.get(option.productId); return Boolean(product && isPrinter(product)); });
  if (printersRecent(state) && !state.cart.length && (wantsMorePrinters(message) || (printerList && extractChoice(message, state.options.length + 1) === state.options.length + 1))) {
    return reply(state, PRINTERS_DRIVE_REPLY, "R8:catalogo_impresoras_drive");
  }

  // R5: eleccion entre las opciones mostradas ("2", "la segunda", "sí" con una sola opcion).
  if (state.stage === "choosing" && state.options.length) {
    // Eligio de la lista (p. ej. una tinta): ya no hay solicitud de suministros pendiente.
    if (extractChoice(message, state.options.length + 1) || isYes(message)) state.ticket = createInitialState().ticket;
    if (extractChoice(message, state.options.length + 1) === state.options.length + 1) {
      const catalogItems = await deps.loadCatalog();
      state.options = [];
      state.stage = state.cart.length ? missingStage(state, deps) : "idle";
      return reply(state, catalogOverview(catalogItems, deps.storeUrl), "R5:catalogo_completo", { intent: "menu", route: "catalog" });
    }
    // "Epson" con la lista a la vista: se elige entre LAS OPCIONES mostradas, no del catalogo entero
    // (en produccion "Epson" con la L4360 en pantalla agrego una L3250).
    const shown = state.options.map((option) => byId.get(option.productId)).filter((product): product is BotProduct => Boolean(product));
    const named = message.split(/\s+/).length <= 4 && !/\?/.test(message) ? searchProducts(shown, message) : [];
    const byName = named.length === 1 ? state.options.findIndex((option) => option.productId === named[0].id) + 1 : 0;
    const choice = extractChoice(message, state.options.length) || (state.options.length === 1 && isYes(message) ? 1 : null) || byName || null;
    if (choice) {
      const option = state.options[choice - 1];
      const current = byId.get(option.productId);
      // Precio vigente del catalogo, no el que se mostro hace horas.
      addToCart(state, current ? toOption(current) : option, 1);
      state.lastOptions = state.options;
      state.options = [];
      return askNext(state, deps, `R5:eleccion_${choice}`, `Agregué *${option.name}* ✅\n\n${cartLines(state.cart)}\nTotal: *${money(cartTotal(state.cart))}*`);
    }
  }

  // "3" al pedir el nombre justo despues de elegir: es otra opcion de la lista que acaba de ver
  // (chats reales: eligen el producto y luego "Ver el catálogo completo").
  const lastOptions = state.lastOptions || [];
  if (lastOptions.length && ["name", "email", "address"].includes(state.stage) && /^\d{1,2}$/.test(message)) {
    const picked = Number(message);
    if (picked === lastOptions.length + 1) {
      state.lastOptions = [];
      return reply(state, `${catalogOverview(catalog, deps.storeUrl)}\n\nTu carrito queda guardado 🛒 ${questionFor(state.stage, deps)}`, "R5:catalogo_tras_elegir", { intent: "menu", route: "catalog" });
    }
    const option = lastOptions[picked - 1];
    if (option) {
      if (state.cart.some((line) => line.productId === option.productId)) {
        return reply(state, `*${option.name}* ya está en tu carrito ✅ ${questionFor(state.stage, deps)}`, "R5:ya_en_carrito");
      }
      const current = byId.get(option.productId);
      addToCart(state, current ? toOption(current) : option, 1);
      return askNext(state, deps, `R5:eleccion_extra_${picked}`, `Agregué también *${option.name}* ✅\n\n${cartLines(state.cart)}\nTotal: *${money(cartTotal(state.cart))}*`);
    }
  }
  if (!["name", "email", "address"].includes(state.stage)) state.lastOptions = [];

  // Solo un saludo ("estimada buenas tardes", "Ola buenas tarde"): se saluda sin pasar por la IA
  // (en produccion la IA a veces lo tomaba como algo que no entendia).
  const onlyGreeting = isGreeting(message) && pureGreeting(message);
  if (onlyGreeting && state.stage === "idle" && !state.cart.length) return greet(state);
  // Llega de un anuncio sin decir que busca ("Vi la publicación en Facebook", "Vengo de TikTok"): bienvenida con el menu.
  if (state.stage === "idle" && !state.cart.length && /\b(vi (su|la|el|tu) (anuncio|publicacion|video|post)|vengo de|los vi en|por (facebook|tiktok|instagram)|(en|de) (facebook|tiktok|instagram|face|fb|ig))\b/.test(normalize(message)) && !wantsService(message) && !wantsSupplies(message) && normalize(message).split(" ").length <= 8) {
    return reply(state, `Hola, qué bueno que nos escribes! 🙌 Te saluda *${botName()}* 🤖, el chatbot de *Megaprinter*.\n\n${ASK_PRODUCT}`, "R9:saludo_anuncio");
  }
  // Solo su nombre ("Soy jaime giler", "Shirley Jiménez"): se guarda y se le pregunta qué busca.
  if (state.stage === "idle" && !state.cart.length && normalize(message).split(" ").length <= 5) {
    // Sin "soy…" solo cuenta si TODAS las palabras van con mayúscula ("Shirley Jiménez"):
    // "Ando buscado un teclado ergonómico" no es un nombre.
    const words = message.trim().split(/\s+/);
    const properName = words.length >= 2 && words.length <= 4 && words.every((word) => /^\p{Lu}/u.test(word));
    const name = (/^(soy|me llamo|mi nombre es)\b/i.test(message) || properName) && !TECH_WORDS.test(normalize(message)) ? nameFrom(message) : "";
    if (name && !searchProducts(catalog, message).length) {
      state.customerName = name;
      return reply(state, `Mucho gusto, ${name.split(" ")[0]} 😊\n\n${ASK_PRODUCT}`, "R9:nombre");
    }
  }

  // Desde aqui se necesita entender el mensaje.
  const extraction = await deps.extract(message, {
    stage: state.stage,
    lastQuestion: state.lastQuestion,
    cart: state.cart,
    history: input.history || "",
    catalog,
  });

  // Despues de una orden, un producto nuevo arranca otro pedido (se conservan los datos del cliente).
  if (state.stage === "ordered" && (extraction.items.length || extraction.intent === "comprar")) {
    Object.assign(state, { cart: [], options: [], paymentMethod: null, bankId: "", orderId: "", orderNumber: "", stage: "idle" });
  }

  if (state.stage === "ordered") {
    if (state.paymentMethod === "transfer" && /transfer|pague|deposit/.test(normalize(message))) {
      return reply(state, "Genial! 🙌 Mándame por aquí la *foto del comprobante* 📸 y el equipo valida tu pago enseguida 💙", "R3:pedir_comprobante", {
        route: "awaitingReceipt",
        orderNumber: state.orderNumber,
        paymentMethod: "transfer",
      });
    }
    // Un saludo despues de la orden es una conversacion nueva (el pedido pudo
    // pagarse hace dias): no se repite la instruccion de pago.
    if (isGreeting(message)) {
      Object.assign(state, { cart: [], options: [], paymentMethod: null, bankId: "", orderId: "", orderNumber: "", stage: "idle" });
      return reply(state, `Hola de nuevo! 👋 ${ASK_PRODUCT}

Para ver el estado de tu pedido escribe *mi pedido*.`, "R9:saludo");
    }
    if (extraction.intent !== "pregunta" && extraction.intent !== "catalogo") {
      return reply(
        state,
        `Tu pedido *${state.orderNumber}* ya está registrado ✅ Si quieres ver cómo va, escríbeme *mi pedido* 📦 Te ayudo con algo más? 😊`,
        "R7:ya_registrado",
        { orderNumber: state.orderNumber },
      );
    }
  }

  // R6: datos del cliente y cambios al carrito.
  const dataBefore = JSON.stringify([state.customerName, state.customerEmail, state.address, state.paymentMethod, state.bankId]);
  applyCustomerData(state, extraction, message, deps);
  if (state.paymentMethod === "transfer" && !deps.banks.length) state.paymentMethod = null;
  if (state.paymentMethod === "card" && !deps.cardEnabled) state.paymentMethod = null;

  for (const productId of extraction.remove) state.cart = state.cart.filter((line) => line.productId !== productId);
  const added: string[] = [];
  for (const item of extraction.items) {
    const product = byId.get(item.productId);
    if (!product) continue;
    addToCart(state, toOption(product), item.quantity);
    added.push(`${item.quantity} × ${product.name}`);
  }
  if (added.length) {
    state.options = [];
    return askNext(state, deps, "R6:agregado", `Agregué ${added.join(", ")} ✅\n\n${cartLines(state.cart)}\nTotal: *${money(cartTotal(state.cart))}*`);
  }
  if (extraction.remove.length) {
    return askNext(state, deps, "R6:quitado", state.cart.length ? `Listo, lo quité 👍\n\n${cartLines(state.cart)}\nTotal: *${money(cartTotal(state.cart))}*` : "Listo, lo quité 👍 Tu carrito quedó vacío.");
  }

  // "tarjeta" / "transferencia" con carrito es la forma de pago, nunca una busqueda
  // de producto (antes "tarjeta" en el resumen agregaba una impresora al pedido).
  const namedMethod = detectPaymentMethod(message);
  if (namedMethod && state.cart.length && state.stage !== "choosing" && extraction.intent !== "pregunta") {
    const available = namedMethod === "card" ? deps.cardEnabled : deps.banks.length > 0;
    if (!available) {
      const other = namedMethod === "card" ? "transferencia bancaria 🏦" : "tarjeta con link de Payphone 💳";
      return askNext(state, deps, "R6:pago_no_disponible", `Por ahora ese medio no lo tenemos activo 🙏 Puedes pagar con ${other}`);
    }
    state.paymentMethod = namedMethod;
    return askNext(state, deps, "R6:pago", "Perfecto 👍");
  }

  // R7: confirmacion del resumen.
  if (state.stage === "confirm") {
    if (isYes(message) && missingStage(state, deps) === "confirm") {
      const order = await deps.createOrder(state);
      state.orderId = order.orderId;
      state.orderNumber = order.orderNumber;
      state.stage = "ordered";
      const bank = chosenBank(state, deps);
      const text =
        state.paymentMethod === "transfer" && bank
          ? transferInstructions(order, bank)
          : state.paymentMethod === "card" && order.paymentLink
            ? cardInstructions(order)
            : `Listo, tu pedido *${order.orderNumber}* ya está registrado 🎉 Una persona del equipo te escribe para coordinar el pago y la entrega 💙`;
      return reply(state, text, "R7:orden_creada", {
        intent: "orden_creada",
        route:
          state.paymentMethod === "transfer" && bank
            ? "checkoutTransfer"
            : state.paymentMethod === "card" && order.paymentLink
              ? "checkoutCard"
              : "checkoutAdvisor",
        orderNumber: order.orderNumber,
        paymentLink: state.paymentMethod === "card" ? order.paymentLink : "",
        paymentMethod: state.paymentMethod,
        total: order.total,
      });
    }
    if (isShortNo(message)) {
      return reply(state, "Claro! ✏️ Qué cambiamos? Escríbeme el dato nuevo (nombre, correo, dirección o forma de pago) o el producto que quieres agregar o quitar 😊", "R7:pedir_cambio");
    }
  }

  // Efectivo: por aqui solo hay tarjeta o transferencia; una persona coordina el pago en tienda.
  if (wantsCash(message) && state.cart.length && ["payment", "bank", "confirm", "address"].includes(state.stage)) {
    return toHuman(state, "Por aquí puedo cobrar con *tarjeta* o *transferencia* 💳🏦 Si prefieres pagar en efectivo en la tienda, te paso con una persona del equipo para que te separe el equipo 🙌", "R6:efectivo");
  }
  // "primero voy a averiguar", "deme un momento": no es un dato del pedido.
  if (["name", "email", "address"].includes(state.stage) && isHesitation(message) && !extractEmail(message)) {
    return reply(state, `Dale, sin apuro 😊 Tu carrito queda guardado. Cuando quieras seguimos: ${questionFor(state.stage, deps).charAt(0).toLowerCase()}${questionFor(state.stage, deps).slice(1)}`, "R6:sin_apuro");
  }

  // "también una impresora" cuando se pide el nombre es un producto, no un nombre.
  const asksProduct =
    /\b(tambien|ademas|otra|otro|agrega|agregame|anade|quiero|busco|necesito)\b/.test(normalize(message)) && searchProducts(catalog, message).length > 0;
  // Respuesta al paso pendiente (nombre, correo, direccion, pago) con reglas.
  if (!asksProduct && ["name", "email", "address", "payment", "bank"].includes(state.stage) && applyStageAnswer(state, message, deps)) {
    return askNext(state, deps, `R6:dato_${state.stage}`);
  }
  const dataChanged = dataBefore !== JSON.stringify([state.customerName, state.customerEmail, state.address, state.paymentMethod, state.bankId]);
  if (state.stage === "confirm" && dataChanged) {
    return askNext(state, deps, "R7:dato_cambiado", "Actualizado 👍");
  }
  // Dio un dato que no era el que se pidio (ej. el correo cuando se pedia el nombre): se guarda y se sigue.
  if (dataChanged && state.cart.length && extraction.intent !== "pregunta") {
    return askNext(state, deps, "R6:datos");
  }

  // R8: catalogo, preguntas y busquedas.
  const pending = state.cart.length && state.stage !== "choosing" ? missingStage(state, deps) : "idle";
  const resume = (text: string) => {
    if (pending === "idle") return text;
    state.stage = pending;
    return `${text}\n\n${pending === "confirm" ? "Seguimos con tu pedido? 🛍️ Respóndeme *sí* para confirmarlo 💙" : questionFor(pending, deps)}`;
  };

  // La IA leyo el historial y entendio algo que las reglas no (chats reales oct-2026:
  // "A4" despues de pedir una resma, "Me puede atender", "Cuenta Pichincha").
  if (!state.cart.length && state.stage !== "choosing") {
    if (extraction.intent === "humano") {
      return toHuman(state, NOT_IN_CATALOG_REPLY, "R2:humano_ia");
    }
    if (extraction.intent === "cuenta_bancaria" && deps.banks.length) return bankAccountsReply(state, deps, message);
    if (extraction.intent === "servicio_tecnico") {
      // El mensaje completo: la busqueda de la IA pierde la pieza y la marca ("cambio de pantalla de una Dell").
      startTicket(state, "servicio_tecnico", partRequest(message) || inferDevice(message) ? message : extraction.searchQuery || message);
      return askTicketNext(state, deps, "R10:servicio_ia", serviceIntro(state.ticket.device));
    }
    if (extraction.intent === "suministros") {
      const asked = extraction.searchQuery || message;
      if (asksInk(normalize(asked))) {
        const inks = await offerInks(state, deps, asked, "R10:tintas_ia");
        if (inks) return inks;
      }
      startTicket(state, "suministros", asked);
      if (!state.ticket.issue) state.ticket.issue = asked.slice(0, 500);
      return askTicketNext(state, deps, "R10:suministros_ia", "Claro! Te ayudo con eso 🧴 Lo cotizamos y un asesor te confirma precio y disponibilidad.");
    }
  }

  // Politica de Meta (2026): nada de asistente de proposito general. Solo Megaprinter.
  // Algo de tecnologia que no esta en el catalogo ("teclado ergonómico", "No tiene eso"): lo atiende un asesor,
  // nunca "eso se me escapa" (Johnny, 15-oct).
  if (extraction.intent === "fuera_de_tema" && (TECH_WORDS.test(normalize(message)) || /\b(tiene|tienen|hay|venden|busco|buscando|necesito)\b/.test(normalize(message)))) {
    return toHuman(state, NOT_IN_CATALOG_REPLY, "R2:no_esta_en_catalogo");
  }
  if (extraction.intent === "fuera_de_tema" && !/^\d{1,3}$/.test(message.trim())) {
    return reply(
      state,
      resume(`Uy, eso se me escapa 🙈 Pero en todo lo de *Megaprinter* cuenta conmigo siempre: equipos, impresoras, cámaras, servicio técnico y tus pedidos 💻🖨️✨`),
      "R8:fuera_de_tema",
    );
  }

  if (extraction.intent === "catalogo") {
    // "catálogo de laptop", "catálogos de la impresora": se muestra esa categoria, no el resumen general.
    const CATEGORY_WORDS: Record<string, RegExp> = { impresoras: /\bimpresora/, laptops: /\b(laptops?|lap ?tops?|lactos?|lapton|computadoras?|portatil(es)?)\b/, monitores: /\bmonitor/, camaras: /\bcamara/ };
    const category = MENU.find((item) => CATEGORY_WORDS[item.key]?.test(normalize(message)));
    if (category && "categories" in category && pending === "idle") {
      const products = catalog.filter((product) => product.kind !== "service" && category.categories.test(normalize(product.category))).sort((a, b) => a.price - b.price);
      if (products.length && category.key === "impresoras") {
        return printersRecent(state) ? reply(state, PRINTERS_DRIVE_REPLY, "R8:catalogo_impresoras_drive") : showPrinters(state, catalog, "R8:catalogo_impresoras");
      }
      if (products.length) return showOptions(state, products.slice(0, 8), `R8:catalogo_${category.key}`, `Estas son nuestras ${category.label.replace(/^\S+\s/, "").toLowerCase()} 👇 (de menor a mayor precio)`);
    }
    return reply(state, resume(catalogOverview(catalog, deps.storeUrl)), "R8:catalogo", { intent: "menu", route: "catalog" });
  }

  const suggested = extraction.suggestions.map((id) => byId.get(id)).filter((product): product is BotProduct => Boolean(product));
  if (extraction.intent === "pregunta" && extraction.answer) {
    if (suggested.length && pending === "idle") {
      if (aboutPrinters(suggested)) return showPrinters(state, catalog, "R8:catalogo_impresoras", suggested, extraction.answer);
      return showOptions(state, suggested, "R8:pregunta_con_opciones", extraction.answer);
    }
    return reply(state, resume(extraction.answer), "R8:pregunta");
  }

  if (extraction.intent === "comprar" || extraction.intent === "pregunta" || (extraction.intent === "otro" && state.stage === "idle")) {
    const found = suggested.length ? suggested : searchProducts(catalog, extraction.searchQuery || message);
    if (found.length && aboutPrinters(found) && pending === "idle") return showPrinters(state, catalog, "R8:catalogo_impresoras", found);
    if (found.length) return showOptions(state, found, "R8:busqueda");
    if (extraction.intent !== "otro") {
      // Sin pedido a medias: lo que no esta en el catalogo lo atiende un asesor (Johnny, 15-oct).
      if (pending === "idle") return toHuman(state, NOT_IN_CATALOG_REPLY, "R2:no_esta_en_catalogo");
      return reply(
        state,
        resume(`No encontré eso en el catálogo 🤔 Prueba con otras palabras (marca, procesador, tipo de impresora) o pídeme el *catálogo*. Si buscas algo especial, escribe *asesor* y te ayuda una persona.`),
        "R8:sin_resultados",
      );
    }
  }

  // R9: saludo o algo que no se entendio: se retoma el paso pendiente.
  // "Hola tienen laptops?": el saludo trae un pedido; se busca antes de mandar el menu (9-dic-2026).
  if (isGreeting(message) && !state.cart.length && !pureGreeting(message)) {
    const found = searchProducts(catalog, message);
    if (found.length) return aboutPrinters(found) ? showPrinters(state, catalog, "R8:catalogo_impresoras", found) : showOptions(state, found, "R8:busqueda");
  }
  if (isGreeting(message) && !state.cart.length) return greet(state);
  if (state.stage === "choosing" && normalize(message).split(" ").length >= 4) {
    // Ya no habla de la lista: se suelta y se ofrece una persona en vez de pedir un numero.
    state.options = [];
    state.stage = state.cart.length ? missingStage(state, deps) : "idle";
    const result = reply(state, `Quiero ayudarte bien con esto 🙌 Te paso con una persona del equipo? Respóndeme *sí*, o elige una opción:\n\n${MENU_LIST}`, "R9:no_entendido_ofrece_asesor");
    state.offeredHuman = true;
    return result;
  }
  if (state.stage === "choosing") {
    return reply(state, "Para elegir, respóndeme con el *número* de la opción 😊 Si buscas otra cosa, cuéntamelo con otras palabras, o escribe *asesor* y te atiende una persona 🙋", "R9:eleccion_no_entendida");
  }
  // Algo que no se entendio sin pedido a medias: se ofrece una persona en vez de repetir el menu.
  if (!state.cart.length) {
    // Un mensaje largo que no se entendio suele ser un caso real: se ofrece una persona (un "sí" la acepta).
    if (normalize(message).split(" ").length >= 7) {
      const result = reply(state, `Quiero ayudarte bien con esto 🙌 Te paso con una persona del equipo? Respóndeme *sí*, o elige una opción:\n\n${MENU_LIST}`, "R9:no_entendido_ofrece_asesor");
      // El texto termina con el menu (no en "?"): el "sí" siguiente igual acepta al asesor (3 chats reales oct-15).
      state.offeredHuman = true;
      return result;
    }
    return reply(state, `Uy, no te entendí bien 🙈 ${ASK_PRODUCT}`, "R9:no_entendido");
  }
  return askNext(state, deps, "R9:siguiente_paso");
}

// ─── Decision del flujo principal (/brain) ───────────────────────────────────

/** Rutas que decide /brain: a que flujo de BuilderBot va el mensaje. */
/**
 * Rutas que decide /brain: una por flujo de BuilderBot (6 flujos: Principal,
 * Conversacion, Catalogo, Checkout tarjeta, Checkout transferencia, Asesor humano).
 * Todos los endpoints procesan el turno completo, asi que pedidos, consultas y
 * fotos se atienden bien aunque no tengan un flujo propio.
 */
export const DECISIONS = ["conversation", "catalog", "checkoutCard", "checkoutTransfer", "human"] as const;
export type Decision = (typeof DECISIONS)[number];

/**
 * Decide el flujo SIN procesar el mensaje: no cambia el carrito, no crea
 * pedidos, no llama a la IA. Usa los mismos detectores que handleTurn, asi el
 * endpoint del flujo destino responde lo mismo que se predijo. Si alguna vez
 * difieren, el destino igual responde bien porque corre el turno completo.
 */
export function decideRoute(
  previous: Partial<BotState> | null,
  input: { message: string; mediaUrl?: string; mediaEvent?: boolean },
  options: { bank: boolean; cardEnabled: boolean },
): { route: Decision; reason: string } {
  const state = { ...createInitialState(), ...(previous || {}) };
  const message = input.message.trim();

  // Fotos: al flujo de transferencia, que en BuilderBot tiene el evento IMAGEN O VIDEO.
  if (input.mediaUrl || (input.mediaEvent && !message)) return { route: "checkoutTransfer", reason: "archivo adjunto" };
  if (!message) return { route: "conversation", reason: "mensaje vacio" };
  // "hablo con una persona?" es una pregunta (se responde que es un bot), no un pedido de asesor.
  // Pero "eres IA? podría atenderme una persona?" si lo es.
  if (asksIfBot(message) && /\b(atender(me)?|atienda|quiero hablar|necesito hablar|prefiero (hablar|una persona)|pasame|paseme|comunicar(me)?)\b/.test(normalize(message))) return { route: "human", reason: "pregunta si es un bot y pide persona" };
  if (asksIfBot(message)) return { route: "conversation", reason: "pregunta si es un bot" };
  // "garantía canon" lleva "garantía" (pide persona), pero se responde con el formulario de Canon.
  if (asksCanonWarranty(message)) return { route: "conversation", reason: "garantía Canon" };
  if (wantsHuman(message)) return { route: "human", reason: "pide una persona" };
  // Menu principal: 9 = asesor, 8 = catalogo.
  const menuChoice = state.menuShown && !state.options.length ? extractChoice(message, MENU.length) : null;
  if (menuChoice && MENU[menuChoice - 1].key === "asesor") return { route: "human", reason: "menu: asesor" };
  if (menuChoice && MENU[menuChoice - 1].key === "catalogo") return { route: "catalog", reason: "menu: catalogo" };
  if (menuChoice) return { route: "conversation", reason: `menu: ${MENU[menuChoice - 1].key}` };
  if (state.offeredHuman && isYes(message)) return { route: "human", reason: "acepta el asesor que ofrecio el bot" };
  if (/^(menu|menú|opciones|inicio|volver)$/i.test(message.replace(/[.!?]/g, "").trim())) return { route: "catalog", reason: "pide el menu" };
  // En traspaso (menos de 1 h desde que paso a una persona): al flujo de asesor, que silencia al bot.
  // Antes muchos traspasos salian del flujo Conversacion (sin paso Silenciar) y Mila seguia hablando.
  if (within(state.handoffAt, HANDOFF_MS) && !wantsTracking(message)) return { route: "human", reason: "en traspaso con una persona" };
  const midCheckout = state.cart.length > 0 && ["name", "email", "address", "payment", "bank", "confirm"].includes(state.stage);
  if (!midCheckout && followsUpCase(message)) return { route: "human", reason: "sigue un caso con el equipo" };
  if (!midCheckout && coordinatesVisit(message)) return { route: "human", reason: "va a la tienda" };
  if (refersToOption(message) && !state.options.length) return { route: "human", reason: "opcion que dio un asesor" };
  if (wantsCash(message) && state.cart.length && ["payment", "bank", "confirm", "address"].includes(state.stage)) return { route: "human", reason: "quiere pagar en efectivo" };
  if (wantsTracking(message) || orderNumberIn(message)) return { route: "conversation", reason: "consulta de pedido" };
  // "sí" al resumen del ticket: se registra y el chat pasa a un asesor (el flujo silencia el bot).
  if (state.stage === "ticket_confirm" && isYes(message)) return { route: "human", reason: "confirma ticket de servicio" };
  if (state.stage === "confirm" && isYes(message)) {
    // Al flujo de tarjeta TAMBIEN con transferencia: los dos llaman a /checkout, pero el flujo
    // "Checkout transferencia" tiene el evento IMAGEN O VIDEO y la Rule de texto nunca llegaba
    // (oct-2026: 4 "sí" por transferencia sin respuesta y sin pedido creado).
    if (state.paymentMethod === "transfer" && options.bank) return { route: "checkoutCard", reason: "confirma pedido por transferencia" };
    if (state.paymentMethod === "card" && options.cardEnabled) return { route: "checkoutCard", reason: "confirma pedido con tarjeta" };
    return { route: "conversation", reason: "confirma pedido sin metodo de pago" };
  }
  if (wantsCatalog(message) && state.stage !== "choosing") return { route: "catalog", reason: "pide el catalogo" };
  return { route: "conversation", reason: "conversacion" };
}
