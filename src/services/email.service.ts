import axios from "axios";

const emailFrom = () => process.env.EMAIL_FROM || "Megaprinter Web <onboarding@resend.dev>";

/**
 * Correos del equipo: team@megaprinter.ec siempre, mas EMAIL_TO si existe
 * (separados por coma).
 */
export const storeRecipients = () => [
  ...new Set(["team@megaprinter.ec", ...(process.env.EMAIL_TO || "").split(",")].map((value) => value.trim().toLowerCase()).filter(Boolean)),
];

/**
 * Envio via Resend. Nunca lanza: un correo caido no debe tumbar un pedido ni
 * la respuesta del bot. OJO: con el remitente de prueba (onboarding@resend.dev)
 * Resend solo entrega al dueño de la cuenta; para llegar a clientes hay que
 * verificar el dominio y poner EMAIL_FROM (ej. "Megaprinter <pedidos@megaprinter.ec>").
 */
export async function sendEmail(
  to: string | string[],
  subject: string,
  html: string,
  replyTo?: string,
  cc: string[] = [],
): Promise<{ ok: boolean; error?: string }> {
  const resendApiKey = process.env.RESEND_API_KEY;
  const recipients = (Array.isArray(to) ? to : [to]).filter(Boolean);
  if (!recipients.length) return { ok: false, error: "Sin destinatario" };
  if (!resendApiKey) return { ok: false, error: "Falta RESEND_API_KEY" };
  try {
    await axios.post(
      "https://api.resend.com/emails",
      { from: emailFrom(), to: recipients, ...(cc.length ? { cc } : {}), ...(replyTo ? { reply_to: replyTo } : {}), subject, html },
      { headers: { Authorization: `Bearer ${resendApiKey}`, "Content-Type": "application/json" }, timeout: 10000 },
    );
    return { ok: true };
  } catch (error: any) {
    const detail = String(error?.response?.data?.message || error?.message || error).slice(0, 300);
    console.error(`[correo] no se pudo enviar "${subject}" a ${recipients.join(", ")}: ${detail}`);
    return { ok: false, error: detail };
  }
}

export const escapeHtml = (value: unknown) =>
  String(value ?? "").replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
