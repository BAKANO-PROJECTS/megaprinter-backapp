import crypto from "crypto";
import { loadStore } from "../services/whatsappBot/store";
import { loadLessons } from "../services/whatsappBot/learning";
import { loadPersona } from "../services/whatsappBot/persona";
import { Request, Response } from "express";
import { OrderModel } from "../models/order.model";
import { ProductModel } from "../models/product.model";
import { WhatsAppSessionModel } from "../models/whatsappSession.model";
import { notifyOrderCreated } from "../services/orderNotifications.service";
import { geminiEnabled, transcribeAudio } from "../services/gemini.service";
import { settleCardPayment } from "../services/payphone.service";
import { createServiceTicket } from "../services/tickets.service";
import { createAlert } from "../services/alerts.service";
import { logBotEvent } from "../services/whatsappBot/activity";
import { applyTeamRules, naturalize } from "../services/whatsappBot/voice";
import { photosEnabled, sendProductPhotos } from "../services/whatsappBot/photos";
import { priceFor } from "../services/pricing";
import { waitUntil } from "@vercel/functions";
import { learnFromChat } from "../services/botLearning.service";
import { NOT_UNDERSTOOD } from "../services/attentionReport.service";
import { confirmPhotoByCustomer, loadPhotoExamples, recordPhoto } from "../services/whatsappBot/photoLearning";
import { claimsPaid } from "../services/whatsappBot/intents";
import {
  activeBankAccounts,
  attachReceipt,
  describeImage,
  uploadCustomerPhoto,
  downloadReceipt,
  isAcceptedReceipt,
  mediaKindFromMime,
  probeMediaKind,
} from "../services/transfer.service";
import { BotProduct, catalogOverview } from "../services/whatsappBot/catalog";
import { aiExtract, heuristicExtract } from "../services/whatsappBot/extractor";
import {
  BotDeps,
  BotState,
  CardCheck,
  CreatedOrder,
  FALLBACK_MESSAGE,
  OrderSummary,
  ReceiptOutcome,
  TurnResult,
  createInitialState,
  decideRoute,
  handleTurn,
  casualMarks,
} from "../services/whatsappBot/router";

/**
 * BOT DE WHATSAPP (BuilderBot Cloud).
 *
 * Contrato igual al de Boloncity: todas las rutas responden HTTP 200 con
 * `{ success, intencion, route, message, step, decision, ... }`. BuilderBot
 * envia `{message}` al cliente y, si se quiere, enruta con Rules por
 * `intencion`. Ver docs/whatsapp-bot.md.
 */

const SUPPORT_PHONE = () => (process.env.BOT_SUPPORT_PHONE || "").trim();
const storeUrl = () => (process.env.PUBLIC_WEB_URL || "https://megaprinter.ec").replace(/\/$/, "");
const cardEnabled = () => Boolean(process.env.PAYPHONE_TOKEN && process.env.PAYPHONE_STORE_ID);

// ─── Lectura del body de BuilderBot ──────────────────────────────────────────

/** Una variable de BuilderBot que no se reemplazo llega literal: "{body}", "{from}". */
const PLACEHOLDER = /^\{\s*[\w.\-]+\s*\}$/;

function clean(value: unknown) {
  if (value == null || typeof value === "object") return "";
  const text = String(value).trim();
  return PLACEHOLDER.test(text) ? "" : text;
}

/**
 * Telefono E.164 de Ecuador ("+593991234567"). WhatsApp puede mandar el JID
 * completo ("593991234567:12@s.whatsapp.net"). Un "…@lid" es un id de
 * privacidad, no un telefono: se usa como sesion ("lid:<digitos>").
 */
export function toE164(value: unknown) {
  const text = clean(value);
  if (!text) return "";
  if (/@lid\b/i.test(text) || /^lid:\d+$/.test(text)) {
    const lid = text.replace(/^lid:/, "").replace(/[:@].*$/, "").replace(/\D/g, "");
    return lid ? `lid:${lid}` : "";
  }
  const digits = text.replace(/[:@].*$/, "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("593")) return `+${digits}`;
  if (/^0\d{9}$/.test(digits)) return `+593${digits.slice(1)}`;
  if (/^9\d{8}$/.test(digits)) return `+593${digits}`;
  return `+${digits}`;
}

const isLid = (phone: string) => phone.startsWith("lid:");

/** Formatos en que pudo quedar guardado el telefono (la web lo guarda como lo escribe el cliente). */
export function phoneVariants(phone: string) {
  if (!phone || isLid(phone)) return [];
  const digits = phone.replace(/\D/g, "");
  if (!digits.startsWith("593")) return [phone, digits];
  const local = digits.slice(3);
  return [phone, digits, `0${local}`, local, `+593 ${local}`, `+593 0${local}`];
}

/** Fuera de produccion, BOT_TEST_PHONE reemplaza el telefono (pruebas por Telegram o Postman). */
function readPhone(body: any) {
  const testPhone = process.env.VERCEL_ENV !== "production" ? toE164(process.env.BOT_TEST_PHONE) : "";
  return testPhone || toE164(clean(body?.phone) || clean(body?.from) || clean(body?.telefono));
}

const ASSISTANT_ROLES = /^(assistant|model|bot|system|asistente|ia|ai)$/i;
const ROLE_LINE = /^\s*(user|usuario|cliente|human|humano|customer|assistant|asistente|model|bot|system|ia|ai)\s*:\s*(.*)$/i;

function historyContent(value: any): string {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map(historyContent).filter(Boolean).join("\n").trim();
  for (const key of ["text", "content", "message", "body", "value"]) {
    if (typeof value?.[key] === "string") return value[key].trim();
  }
  return "";
}

/**
 * Ultimo mensaje del CLIENTE dentro de `{history}` (flow que solo manda el
 * historial). Acepta arreglo de `{role, content}`, ese arreglo como JSON o
 * texto con lineas "user: …" / "assistant: …".
 */
export function latestUserMessage(history: unknown): string {
  if (history == null) return "";
  let value: any = history;
  if (typeof value === "string") {
    const text = clean(value);
    if (!text) return "";
    try {
      value = JSON.parse(text);
    } catch {
      const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      if (!lines.some((line) => ROLE_LINE.test(line))) return lines.length === 1 ? lines[0] : "";
      let last = "";
      let current: { assistant: boolean; parts: string[] } | null = null;
      for (const line of lines) {
        const match = line.match(ROLE_LINE);
        if (match) {
          if (current && !current.assistant) last = current.parts.join("\n");
          current = { assistant: ASSISTANT_ROLES.test(match[1]), parts: [match[2]] };
        } else if (current) current.parts.push(line);
      }
      if (current && !current.assistant) last = current.parts.join("\n");
      return last.trim();
    }
  }
  const items = Array.isArray(value)
    ? value
    : (["messages", "history", "conversation", "data"].map((key) => value?.[key]).find(Array.isArray) as any[]) || [];
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (ASSISTANT_ROLES.test(String(item?.role ?? item?.sender ?? item?.type ?? "user"))) continue;
    const content = historyContent(item?.content ?? item?.parts ?? item?.text ?? item?.body ?? item);
    if (content) return content;
  }
  return "";
}

/** Ultimos turnos del {history} de BuilderBot como texto "Cliente: … / Bot: …" (vacio si no llega). */
export function builderBotHistory(value: unknown, maxEntries = 12): string {
  let data: any = value;
  if (typeof data === "string") {
    const text = clean(data);
    if (!text) return "";
    try {
      data = JSON.parse(text);
    } catch {
      return text.split(/\r?\n/).filter((line) => line.trim()).slice(-maxEntries).join("\n").slice(-3000);
    }
  }
  const items = Array.isArray(data)
    ? data
    : (["messages", "history", "conversation", "data"].map((key) => data?.[key]).find(Array.isArray) as any[]) || [];
  return items
    .slice(-maxEntries)
    .map((item: any) => {
      const content = historyContent(item?.content ?? item?.parts ?? item?.text ?? item?.body ?? item);
      if (!content) return "";
      const assistant = ASSISTANT_ROLES.test(String(item?.role ?? item?.sender ?? item?.type ?? "user"));
      return `${assistant ? "Bot" : "Cliente"}: ${content.slice(0, 400)}`;
    })
    .filter(Boolean)
    .join("\n")
    .slice(-3000);
}

function rawText(body: any) {
  return [body?.rawMessage, body?.rawMess, body?.body, body?.message, body?.mensaje].map(clean).find(Boolean) || latestUserMessage(body?.history);
}

/** BuilderBot manda los eventos sin texto como "_event_media__<uuid>", "_event_document__…". */
const EVENT = /^_event_(\w*?)__/i;

function readMessage(body: any) {
  const text = rawText(body);
  return EVENT.test(text) ? "" : text.slice(0, 1500);
}

/** URL del archivo (comprobante). BuilderBot la expone como {urlTempFile}; se aceptan otros nombres. */
export function readMediaUrl(body: any) {
  const keys = ["urlTempFile", "tempFile", "fileUrl", "mediaUrl", "imageUrl", "url"];
  const candidates = [...keys.map((key) => body?.[key]), ...keys.map((key) => body?.data?.[key])];
  return candidates.map(clean).find((value) => /^https?:\/\//i.test(value)) || "";
}

/** Tipo de archivo segun el evento de BuilderBot ("_event_video__…", "_event_voice_note__…"). */
function mediaEventKind(body: any): "video" | "audio" | "file" | undefined {
  const name = rawText(body).match(EVENT)?.[1] || "";
  if (!name || /location|ubicacion/i.test(name)) return undefined;
  if (/video/i.test(name)) return "video";
  if (/voice|audio|note/i.test(name)) return "audio";
  return "file";
}

// ─── Dependencias reales del router ──────────────────────────────────────────

let catalogCache: { at: number; products: BotProduct[] } | null = null;

export async function loadCatalog(): Promise<BotProduct[]> {
  if (catalogCache && Date.now() - catalogCache.at < 60_000) return catalogCache.products;
  const docs = await ProductModel.find({ active: true }).populate("category", "name").sort({ category: 1, price: 1 }).lean();
  const products: BotProduct[] = docs.map((doc: any) => ({
    id: String(doc._id),
    name: doc.name,
    price: doc.price,
    originalPrice: doc.originalPrice ?? null,
    category: doc.category?.name || (doc.kind === "service" ? "Servicio técnico" : "Otros"),
    kind: doc.kind,
    description: doc.description || "",
    specs: (doc.specifications || []).map((spec: any) => `${spec.label}: ${spec.value}`).join("; "),
    imageUrl: doc.imageUrl || "",
  }));
  catalogCache = { at: Date.now(), products };
  return products;
}

const sourceFor = (method: BotState["paymentMethod"]) => (method === "card" ? "payphone" : method === "transfer" ? "transfer" : "whatsapp");

async function createBotOrder(phone: string, state: BotState): Promise<CreatedOrder> {
  // Precios vigentes de Mongo: el carrito solo aporta ids y cantidades.
  const products = await ProductModel.find({ _id: { $in: state.cart.map((line) => line.productId) }, active: true }).lean();
  const byId = new Map(products.map((product: any) => [String(product._id), product]));
  const items = state.cart
    .filter((line) => byId.has(line.productId))
    .map((line) => ({ name: byId.get(line.productId)!.name, price: byId.get(line.productId)!.price, quantity: line.quantity }));
  if (!items.length) throw new Error("Ningun producto del carrito sigue activo");

  const source = sourceFor(state.paymentMethod);
  // Con tarjeta se suma el 8% (9-dic-2026); transferencia va al precio publicado.
  const { subtotalAmount, cardSurcharge, totalAmount } = priceFor(
    items.reduce((sum, item) => sum + item.price * item.quantity, 0),
    source === "payphone",
  );
  const order = await OrderModel.create({
    customerName: state.customerName,
    customerEmail: state.customerEmail,
    customerPhone: isLid(phone) ? "WhatsApp (número oculto)" : phone,
    address: state.address,
    items,
    totalAmount,
    subtotalAmount,
    cardSurcharge,
    source,
    channel: "whatsapp_bot",
    whatsappPhone: isLid(phone) ? "" : phone,
    status: source === "whatsapp" ? "whatsapp" : "pending",
    ...(source === "transfer"
      ? { transfer: { status: "awaiting_receipt", account: (await activeBankAccounts()).find((account) => account.id === state.bankId) } }
      : {}),
  });

  notifyOrderCreated(order, "WhatsApp (bot)");

  return {
    orderId: String(order._id),
    orderNumber: order.orderNumber || String(order._id),
    total: totalAmount,
    paymentLink: source === "payphone" ? `${storeUrl()}/pagar/${order.paymentToken}` : "",
  };
}

/** Pedido por transferencia que espera comprobante: el de la conversacion o el ultimo del telefono. */
async function transferOrderFor(phone: string, orderId: string) {
  const open = { source: "transfer", status: "pending", "transfer.status": { $in: ["awaiting_receipt", "rejected", "in_review"] } };
  if (orderId) {
    const order = await OrderModel.findOne({ _id: orderId, ...open });
    if (order) return order;
  }
  const variants = phoneVariants(phone);
  if (!variants.length) return null;
  return OrderModel.findOne({ ...open, $or: [{ whatsappPhone: { $in: variants } }, { customerPhone: { $in: variants } }] }).sort({ createdAt: -1 });
}

/**
 * Archivo del cliente. La IA mira primero QUE es: solo un comprobante real se
 * guarda en el pedido por transferencia; una foto de producto (o captura de
 * Instagram) se cruza con el catalogo; videos y audios no se procesan.
 */
async function receiveMedia(phone: string, orderId: string, mediaUrl: string): Promise<ReceiptOutcome> {
  try {
    const probed = await probeMediaKind(mediaUrl);
    if (probed) return { status: probed };

    let file;
    try {
      file = await downloadReceipt(mediaUrl);
    } catch (error: any) {
      // Archivos de mas de 10 MB: casi siempre videos.
      if (/maxContentLength/i.test(String(error?.message))) return { status: "video" };
      throw error;
    }
    const kind = mediaKindFromMime(file.mimeType);
    if (kind) return { status: kind };
    if (!isAcceptedReceipt(file.mimeType)) return { status: "unsupported" };

    const order = await transferOrderFor(phone, orderId);
    const storeReceipt = async (): Promise<ReceiptOutcome> => {
      if (!order) return { status: "no_order" };
      const { analysis } = await attachReceipt(order, file, "whatsapp");
      return {
        status: "stored",
        orderNumber: order.orderNumber || String(order._id),
        total: order.totalAmount,
        detectedAmount: analysis?.detectedAmount ?? null,
        amountMatches: analysis?.amountMatches ?? null,
        isReceipt: analysis?.isReceipt ?? null,
      };
    };

    // Un PDF se trata como comprobante. Sin IA disponible, tambien (comportamiento seguro).
    if (!file.mimeType.startsWith("image/")) return storeReceipt();
    const [catalog, examples] = await Promise.all([loadCatalog(), loadPhotoExamples()]);
    const insight = await describeImage(file, catalog, examples);
    if (!insight || insight.kind === "receipt") return storeReceipt();

    // Copia propia de la foto (la URL de BuilderBot vence): va al ticket si es de una solicitud y a la vista si es un producto.
    const photoUrl = await uploadCustomerPhoto(file).catch(() => "");
    const photoMatchId =
      insight.kind === "product"
        ? await recordPhoto({
            phone,
            imageUrl: photoUrl,
            description: insight.description,
            searchQuery: insight.searchQuery,
            suggestedIds: insight.productIds,
            exactMatch: insight.exactMatch,
          })
        : "";

    return {
      status: "image",
      kind: insight.kind,
      description: insight.description,
      searchQuery: insight.searchQuery,
      productIds: insight.productIds,
      exactMatch: insight.exactMatch,
      photoMatchId,
      photoUrl,
      pendingOrderNumber: order?.orderNumber || undefined,
    };
  } catch (error) {
    console.error("[whatsapp-bot] no se pudo procesar el archivo:", error instanceof Error ? error.message : error);
    return { status: "error" };
  }
}

/** "pagado": verifica con Payphone el pedido de tarjeta del chat o el ultimo pendiente del telefono. */
async function checkCardPayment(phone: string, orderId: string): Promise<CardCheck | null> {
  const variants = phoneVariants(phone);
  const card = { source: "payphone" };
  const order: any =
    (orderId && (await OrderModel.findOne({ _id: orderId, ...card }))) ||
    (variants.length
      ? await OrderModel.findOne({ ...card, status: { $in: ["pending", "cancelled", "paid"] }, $or: [{ whatsappPhone: { $in: variants } }, { customerPhone: { $in: variants } }] }).sort({ createdAt: -1 })
      : null);
  if (!order) return null;
  const outcome = await settleCardPayment(order);
  if (outcome === "not_applicable") return null;
  return {
    outcome,
    orderNumber: order.orderNumber || String(order._id),
    total: order.totalAmount,
    paymentLink: `${storeUrl()}/pagar/${order.paymentToken}`,
  };
}

async function findOrders(phone: string, orderNumber?: string): Promise<OrderSummary[]> {
  const filter = orderNumber
    ? { orderNumber }
    : phoneVariants(phone).length
      ? { $or: [{ whatsappPhone: { $in: phoneVariants(phone) } }, { customerPhone: { $in: phoneVariants(phone) } }] }
      : null;
  if (!filter) return [];
  const orders = await OrderModel.find(filter).sort({ createdAt: -1 }).limit(5).lean();
  return orders.map((order: any) => ({
    id: String(order._id),
    orderNumber: order.orderNumber || String(order._id).slice(-6).toUpperCase(),
    status: order.status,
    source: order.source,
    total: order.totalAmount,
    transferStatus: order.transfer?.status || "",
    paymentLink: order.source === "payphone" && order.status === "pending" && order.paymentToken ? `${storeUrl()}/pagar/${order.paymentToken}` : "",
    carrier: order.shipping?.carrier || "",
    trackingNumber: order.shipping?.trackingNumber || "",
    trackingUrl: order.paymentToken ? `${storeUrl()}/pedido/${order.paymentToken}` : "",
    createdAt: order.createdAt,
  }));
}

async function buildDeps(phone: string): Promise<BotDeps> {
  // Sucursales del panel (cache 1 min) y lecciones del aprendizaje diario (cache 5 min).
  await Promise.all([loadStore(), loadLessons(), loadPersona()]);
  return {
    loadCatalog,
    extract: geminiEnabled() ? aiExtract : heuristicExtract,
    createOrder: (state) => createBotOrder(phone, state),
    receiveReceipt: (orderId, mediaUrl) => receiveMedia(phone, orderId, mediaUrl),
    findOrders: (orderNumber) => findOrders(phone, orderNumber),
    checkCardPayment: (orderId) => checkCardPayment(phone, orderId),
    createTicket: async (draft) => {
      const ticket = await createServiceTicket({
        ...draft,
        channel: "whatsapp_bot",
        customerPhone: isLid(phone) ? "WhatsApp (número oculto)" : phone,
        chatPhone: phone,
      });
      return { ticketNumber: ticket.ticketNumber || "" };
    },
    banks: await activeBankAccounts(),
    cardEnabled: cardEnabled(),
    supportPhone: SUPPORT_PHONE(),
    storeUrl: storeUrl(),
  };
}

// ─── Turno con candado y reintentos ──────────────────────────────────────────

const TURN_LOCK_MS = 45_000;
const TURN_WAIT_MS = 25_000;
const RETRY_WINDOW_MS = 5_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Toma el candado del telefono (y crea la sesion si no existe) de forma atomica. */
async function acquireTurnLock(phone: string): Promise<any | null> {
  const deadline = Date.now() + TURN_WAIT_MS;
  for (;;) {
    const now = new Date();
    try {
      const session = await WhatsAppSessionModel.findOneAndUpdate(
        { phone, $or: [{ turnLockUntil: null }, { turnLockUntil: { $lt: now } }] },
        { $set: { turnLockUntil: new Date(now.getTime() + TURN_LOCK_MS) } },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      ).lean();
      if (session) return session;
    } catch (error: any) {
      // E11000: la sesion existe con el candado tomado (el upsert intento crear otra).
      if (error?.code !== 11000) throw error;
    }
    if (Date.now() > deadline) return null;
    await sleep(250);
  }
}

const turnHash = (message: string, mediaUrl: string) => crypto.createHash("sha1").update(`${message}|${mediaUrl}`).digest("hex");

const isResetKeyword = (message: string) => message.toLowerCase().normalize("NFD").replace(/[^a-z]/g, "") === "reiniciatodo";

type TurnOutcome = TurnResult & { duplicated?: boolean; heard?: string };

/** Nota de voz: se descarga y se transcribe para atenderla como texto. "" si no es audio o no se pudo. */
async function hearVoiceNote(body: any, mediaUrl: string) {
  // BuilderBot ya transcribe la nota de voz ("Transcribir audio" → {aiVoice}): se usa tal cual (9-dic-2026).
  const transcribed = clean(body?.voiceText) || clean(body?.aiVoice);
  if (transcribed) return transcribed.slice(0, 1500);
  if (!mediaUrl || !geminiEnabled() || /\.(jpe?g|png|webp|gif|pdf)(\?|$)/i.test(mediaUrl)) return "";
  try {
    if (mediaEventKind(body) !== "audio" && (await probeMediaKind(mediaUrl)) !== "audio") return "";
    return await transcribeAudio(await downloadReceipt(mediaUrl));
  } catch (error) {
    console.error("[whatsapp-bot] no se pudo transcribir el audio:", error instanceof Error ? error.message : error);
    return "";
  }
}

async function runTurn(body: any): Promise<TurnOutcome | null> {
  const phone = readPhone(body);
  if (!phone) {
    console.warn("[whatsapp-bot] mensaje sin telefono valido. Revisa que el nodo HTTP mande phone = {from}", JSON.stringify(body).slice(0, 300));
    return null;
  }
  const arrivedAt = Date.now();
  let message = readMessage(body);
  let mediaUrl = readMediaUrl(body);
  let mediaEvent = mediaEventKind(body);

  if (isResetKeyword(message)) {
    await WhatsAppSessionModel.replaceOne({ phone }, { phone, history: [], state: null }, { upsert: true });
    const state = createInitialState();
    return { state, reply: "Listo, empezamos de cero 🔄✨ Cuéntame qué estás buscando 😊", route: "conversation", intent: "conversar", step: "idle", decision: "R0:reinicio" };
  }

  const session = await acquireTurnLock(phone);
  if (!session) {
    const state = createInitialState();
    return { state, reply: "Estoy terminando de procesar tu mensaje anterior. Dame unos segundos 🙏", route: "conversation", intent: "conversar", step: state.stage, decision: "R0:ocupado" };
  }

  let released = false;
  try {
    // BuilderBot reintenta si la respuesta tarda: el mismo mensaje dentro de 5 s
    // (o mientras se procesaba) recibe la misma respuesta y no crea otra orden.
    const hash = turnHash(message, mediaUrl);
    const lastAt = session.lastMessageAt ? new Date(session.lastMessageAt).getTime() : 0;
    // Excepcion: "pagado" siempre se vuelve a verificar con Payphone (el pago pudo
    // aprobarse entre un mensaje y otro; verificar dos veces nunca cobra dos veces).
    if (session.lastResponse && session.lastMessageHash === hash && !claimsPaid(message) && (arrivedAt <= lastAt || arrivedAt - lastAt < RETRY_WINDOW_MS)) {
      await WhatsAppSessionModel.updateOne({ phone }, { $set: { turnLockUntil: null } });
      released = true;
      return { ...(session.lastResponse as TurnResult), decision: "R0:duplicado", duplicated: true };
    }

    // Audio del cliente: Mila lo escucha (transcripcion) y lo atiende como si lo hubiera escrito.
    const heard = await hearVoiceNote(body, mediaUrl);
    if (heard) {
      message = heard;
      mediaUrl = "";
      mediaEvent = undefined;
    }

    const previous = { ...createInitialState(), ...(session.state || {}) } as BotState;
    const history = [...(session.history || [])];
    // Contexto para la IA: el {history} de BuilderBot si llega (incluye lo que
    // escribio un asesor a mano); si no, el historial guardado por telefono.
    const recent =
      builderBotHistory(body?.history) ||
      history
        .slice(-8)
        .map((entry: any) => `${entry.role === "user" ? "Cliente" : "Bot"}: ${String(entry.content).slice(0, 400)}`)
        .join("\n");

    const result = await handleTurn(
      previous,
      {
        message,
        mediaUrl: mediaUrl || undefined,
        mediaWithoutUrl: !mediaUrl && Boolean(mediaEvent),
        mediaEvent,
        history: recent,
      },
      await buildDeps(phone),
    );

    // La vista aprende: eligio un producto de la lista que salio de su foto.
    if (previous.photoMatchId) {
      const chosen = result.decision.startsWith("R5:eleccion") ? result.state.cart.at(-1)?.productId : "";
      if (chosen && previous.options.some((option) => option.productId === chosen)) await confirmPhotoByCustomer(previous.photoMatchId, chosen);
      // Se olvida al elegir o al salir de la lista (si no llego otra foto en este turno).
      if (result.state.photoMatchId === previous.photoMatchId && (chosen || result.state.stage !== "choosing")) delete result.state.photoMatchId;
    }

    // Reglas del equipo (panel → Personalidad): si la respuesta las contradice, la IA la corrige.
    // Pasa por TODAS las respuestas, tambien las fijas (servicio, repuestos, menu): antes no las veian (Selena, 17-oct).
    // R11: textos con links oficiales (garantia Canon): van tal cual, ni reglas ni voz.
    const fixedText = /^R(0|11):/.test(result.decision);
    const ruled = geminiEnabled() && !fixedText ? await applyTeamRules(result.reply, message, recent, await loadPersona()) : null;
    if (ruled && !ruled.ok) {
      result.reply = ruled.message;
      result.decision = `${result.decision}|regla_equipo`;
      if (ruled.endFlow) {
        // Lo que se iba a abrir (ticket, cotizacion, lista) ya no aplica.
        const checkout = ["name", "email", "address", "payment", "bank", "confirm"];
        result.state.stage = result.state.cart.length && checkout.includes(previous.stage) ? previous.stage : "idle";
        result.state.ticket = createInitialState().ticket;
        result.state.options = [];
        result.images = [];
        result.step = result.state.stage;
      }
    } else if (!fixedText && geminiEnabled() && process.env.BOT_AI_VOICE !== "off" && !/^R9:(saludo|menu)|^R1:(foto|imagen)|^R8:(tienda|catalogo)|^R5:(menu_catalogo|catalogo_completo)|^R10:ticket_(nombre|creado|sin_nombre|mas_detalle)|^R2:/.test(result.decision) && !result.reply.includes("🧾")) {
      // Voz de Mila con IA: conversa con lo que dijo el cliente, sin repetir sus ultimos mensajes.
      // Los resumenes con datos (🧾), el saludo y el menu acordados con el cliente van tal cual.
      const lastBotMessages = history.filter((entry: any) => entry.role === "assistant").slice(-3).map((entry: any) => String(entry.content));
      result.reply = await naturalize(result.reply, lastBotMessages, message);
    }

    // El cliente repite lo mismo que en su mensaje anterior: Mila no le contesto lo que pedia (dispara el aprendizaje).
    const lastUser = history.filter((entry: any) => entry.role === "user").at(-1);
    const flat = (text: string) => text.toLowerCase().normalize("NFD").replace(/[^a-z0-9]/g, "");
    if (message && lastUser && flat(message).length > 3 && flat(message) === flat(String(lastUser.content))) (result as TurnOutcome & { repeated?: boolean }).repeated = true;

    const userEntry = heard ? `🎤 ${heard}` : message || (mediaUrl ? "[archivo adjunto]" : "");
    const fileUrl = readMediaUrl(body);
    if (userEntry) history.push({ role: "user", content: userEntry.slice(0, 2000), ...(fileUrl ? { mediaUrl: fileUrl } : {}), createdAt: new Date() });
    history.push({ role: "assistant", content: result.reply.slice(0, 2000), createdAt: new Date() });

    await WhatsAppSessionModel.updateOne(
      { phone },
      {
        $set: {
          state: JSON.parse(JSON.stringify(result.state)),
          history: history.slice(-30),
          lastMessageHash: hash,
          lastMessageAt: new Date(),
          lastResponse: JSON.parse(JSON.stringify(result)),
          turnLockUntil: null,
        },
      },
    );
    released = true;
    return heard ? { ...result, heard } : result;
  } finally {
    if (!released) await WhatsAppSessionModel.updateOne({ phone }, { $set: { turnLockUntil: null } }).catch(() => {});
  }
}

// ─── Respuestas ──────────────────────────────────────────────────────────────

const NO_PHONE_MESSAGE = "No logré leer tu número de WhatsApp 🙏 Escríbenos de nuevo en un momento.";
const ERROR_MESSAGE = "Dame un segundito 🙏 Se me cruzaron los cables con ese mensaje, me lo repites? 😅";

export const BOT_FALLBACK = {
  success: false,
  intencion: "conversar",
  route: "conversation",
  message: "Uy, tuve un problemita con tu mensaje 😅 Me lo repites?",
  missingData: [],
};

/**
 * Fotos de los productos dentro de `message`. Cada foto va en su propio parrafo
 * (titulo + link): el nodo HTTP de BuilderBot parte el mensaje por parrafos
 * ("split") y con "interpretLinks" manda el link de la imagen como foto.
 */
export function withImages(text: string, images: TurnResult["images"] = []) {
  if (!images.length) return text;
  return [...images.map((image) => `${image.caption}\n${image.url}`), text].join("\n\n");
}

function toBotResponse(result: TurnResult | null) {
  if (!result) return { ...BOT_FALLBACK, message: NO_PHONE_MESSAGE, readyToCheckout: false };
  return {
    success: true,
    // Para las Rules de BuilderBot: conversar | menu | dudas | consultar_pedido | orden_creada | comprobante_recibido.
    intencion: result.intent,
    telefonoSoporte: SUPPORT_PHONE(),
    route: result.route,
    // Nunca vacio: BuilderBot mandaria un mensaje en blanco. Las fotos van antes del texto.
    message: withImages(casualMarks(result.reply || FALLBACK_MESSAGE), result.images),
    images: result.images || [],
    media: result.images?.[0]?.url || "",
    step: result.step,
    decision: result.decision,
    readyToCheckout: result.step === "confirm",
    orderNumber: result.orderNumber || "",
    paymentMethod: result.paymentMethod || result.state.paymentMethod || "",
    paymentLink: result.paymentLink || "",
    total: result.total ?? null,
    cart: result.state.cart.map((line) => ({ productId: line.productId, name: line.name, quantity: line.quantity, price: line.price })),
    missingData: [],
  };
}

/** Texto en una linea y corto, para que cada mensaje sea una sola linea en los logs de Vercel. */
const oneLine = (text: string, max = 220) => {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

const input = (req: Request) => ({ ...(req.query || {}), ...(req.body || {}) });

/**
 * POST /whatsapp-bot/brain — FLUJO PRINCIPAL. Solo DECIDE a que flujo va el
 * mensaje (`route`); no responde al cliente ni toca el pedido. En BuilderBot:
 * "Enviar al cliente" APAGADO y una Rule por cada `route`.
 */
export async function whatsappBotDecide(req: Request, res: Response) {
  try {
    const body = input(req);
    const phone = readPhone(body);
    const message = readMessage(body);
    const mediaUrl = readMediaUrl(body);
    if (!phone) return res.json({ success: false, route: "conversation", decision: "sin telefono", message: "" });
    if (isResetKeyword(message)) return res.json({ success: true, route: "conversation", decision: "reinicio", message: "" });

    const startedAt = Date.now();
    const session: any = await WhatsAppSessionModel.findOne({ phone }, { state: 1 }).lean();
    const { route, reason } = decideRoute(session?.state, { message, mediaUrl, mediaEvent: Boolean(mediaEventKind(body)) }, {
      bank: (await activeBankAccounts()).length > 0,
      cardEnabled: cardEnabled(),
    });
    console.log(`[bot] ${phone} 🧠 /brain → ${route} (${reason}) ${Date.now() - startedAt}ms | 👤 ${oneLine(message || (mediaUrl ? "[archivo]" : ""))}`);
    logBotEvent({
      phone,
      endpoint: "brain",
      kind: "decision",
      route,
      decision: reason,
      step: session?.state?.stage || "idle",
      message: message || (mediaUrl ? "[archivo adjunto]" : ""),
      mediaUrl,
      durationMs: Date.now() - startedAt,
    });
    res.json({ success: true, route, decision: reason, step: session?.state?.stage || "idle", message: "" });
  } catch (error) {
    console.error("[whatsapp-bot] error en brain:", error);
    logBotEvent({
      phone: readPhone(input(req)),
      endpoint: "brain",
      kind: "error",
      message: readMessage(input(req)),
      error: error instanceof Error ? error.message : String(error),
    });
    // Ante cualquier falla, a conversacion: ese flujo siempre responde algo.
    res.json({ success: false, route: "conversation", decision: "error", message: "" });
  }
}

/**
 * Endpoints de los flujos destino (/conversation, /checkout, /catalog,
 * /search-order, /human). Todos procesan el mensaje completo y responden en
 * `message`: el turno es la unica fuente de verdad, la ruta solo elige la puerta.
 */
export async function whatsappBotTurn(req: Request, res: Response) {
  const body = input(req);
  const startedAt = Date.now();
  // Endpoint del flujo que llamo (conversation, checkout, media...), para la bitacora.
  const endpoint = req.path.split("/").filter(Boolean).pop() || "turn";
  const phone = readPhone(body);
  let message = readMessage(body) || (readMediaUrl(body) ? "[archivo adjunto]" : "");
  try {
    const result = await runTurn(body);
    // Lo que dijo en el audio queda en la bitacora: asi el aprendizaje tambien lo revisa.
    if (result?.heard) message = `🎤 ${result.heard}`;
    if (result) {
      // Alguien pidio una persona: alerta en el panel (los tickets ya avisan por su cuenta).
      if (result.route === "human" && !result.decision.startsWith("R10:") && !(result as any).duplicated) {
        createAlert(
          "human_handoff",
          `🙋 ${result.state.customerName || phone} quiere hablar con un asesor`,
          `Dijo: "${message.slice(0, 160)}". El bot quedó en silencio en ese chat.`,
          `/admin/bot?phone=${encodeURIComponent(phone)}`,
        );
      }
      if (result.alert && !(result as any).duplicated) {
        createAlert(result.alert.type, result.alert.title, `${result.alert.body} · ${phone}`, `/admin/bot?phone=${encodeURIComponent(phone)}`);
      }
      // Sin correo al pasar a asesor: nadie recibe avisos en el momento, solo el resumen diario (5-nov-2026).
      console.log(
        `[bot] ${phone} /${endpoint} → ${result.route} ${result.decision} paso=${result.step}${result.orderNumber ? ` ${result.orderNumber}` : ""} ${Date.now() - startedAt}ms | 👤 ${oneLine(message)} | 🤖 ${oneLine(result.reply)}`,
      );
      logBotEvent({
        phone,
        endpoint,
        kind: "turn",
        route: result.route,
        decision: result.decision,
        intent: result.intent,
        step: result.step,
        message,
        reply: result.reply,
        mediaUrl: readMediaUrl(body),
        orderNumber: result.orderNumber || "",
        duplicated: Boolean((result as any).duplicated),
        durationMs: Date.now() - startedAt,
      });
    }
    // Aprendizaje al momento: si el chat salio mal, la IA lo revisa despues de responder (no demora al cliente).
    const trigger = !result || (result as any).duplicated ? "" : NOT_UNDERSTOOD.test(result.decision) ? "no_entendio" : result.route === "human" && result.notifyTeam ? "asesor" : (result as any).repeated ? "repitio" : "";
    if (trigger) waitUntil(learnFromChat(phone, trigger));

    // Fotos como imagen de WhatsApp antes del texto; las que no salgan van como link en el mensaje.
    if (result?.images?.length && !(result as any).duplicated) {
      result.images = await sendProductPhotos(phone, result.images);
      // Catalogo largo (las 22 impresoras): las que no alcanzaron siguen saliendo despues de responder,
      // como imagen y no como link (9-dic-2026).
      if (result.images.length > 3 && photosEnabled()) {
        const pending = result.images;
        result.images = [];
        waitUntil(sendProductPhotos(phone, pending, 150000).then((left) => left.length && console.warn(`[bot] ${phone} 📷 ${left.length} fotos sin enviar`)));
      }
    }
    res.json(toBotResponse(result));
  } catch (error) {
    console.error(`[bot] ${phone} /${endpoint} ❌ ERROR | 👤 ${oneLine(message)} |`, error);
    logBotEvent({
      phone,
      endpoint,
      kind: "error",
      message,
      error: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - startedAt,
    });
    res.json({ ...BOT_FALLBACK, message: ERROR_MESSAGE });
  }
}

/** POST /whatsapp-bot/media (alias /transfer-receipt): fotos, PDF, videos y audios del cliente. */
export async function whatsappBotTransferReceipt(req: Request, res: Response) {
  const body = input(req);
  // Sin archivo pero con texto ("¿cuanto era?"): se atiende como conversacion normal.
  // Un evento de video/audio sin URL tambien pasa: el turno responde que no se procesa.
  const voiceText = clean(body?.voiceText) || clean(body?.aiVoice);
  if (!readMediaUrl(body) && !readMessage(body) && !mediaEventKind(body) && !voiceText) {
    return res.json({ ...BOT_FALLBACK, success: false, message: "Uy, no logré abrir tu archivo 😕 Me reenvías la foto? 📸" });
  }
  return whatsappBotTurn(req, res);
}

/** GET|POST /whatsapp-bot/catalog: con mensaje corre el turno; sin mensaje, solo el resumen. */
export async function whatsappBotCatalog(req: Request, res: Response) {
  try {
    const body = input(req);
    if (readMessage(body) && readPhone(body)) return whatsappBotTurn(req, res);
    res.json({ success: true, intencion: "menu", route: "catalog", message: catalogOverview(await loadCatalog(), storeUrl()), missingData: [] });
  } catch (error) {
    console.error("[whatsapp-bot] error en catalog:", error);
    res.json({ ...BOT_FALLBACK, message: ERROR_MESSAGE });
  }
}
