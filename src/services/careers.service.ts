import { UploadApiResponse } from "cloudinary";
import cloudinary from "../config/cloudinary";
import { escapeHtml, storeRecipients } from "./email.service";

export const POSITION = "Asesor de ventas y atención al cliente";

/** Sube el CV a Cloudinary como archivo crudo (PDF/Word) conservando la extensión. */
export async function uploadCv(file: Express.Multer.File, baseName: string) {
  const extension = (file.originalname.split(".").pop() || "pdf").toLowerCase();
  return new Promise<UploadApiResponse>((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { folder: "megaprinter/cv", resource_type: "raw", public_id: `${baseName}-${Date.now()}.${extension}` },
      (error, upload) => (error || !upload ? reject(error || new Error("No se pudo subir el CV")) : resolve(upload)),
    );
    stream.end(file.buffer);
  });
}

/** Enlace firmado y temporal de descarga (la entrega pública de PDFs está bloqueada). */
export const cvDownloadUrl = (publicId: string) =>
  cloudinary.utils.private_download_url(publicId, "", { resource_type: "raw", type: "upload" });

interface ApplicationMail {
  firstName: string;
  lastName: string;
  age: number;
  phone: string;
  experience: string;
  cvUrl: string;
}

/** Alerta interna para el equipo (team@ y EMAIL_TO). Al postulante no se le escribe. */
export function buildApplicationEmail(data: ApplicationMail) {
  const fullName = `${data.firstName} ${data.lastName}`;
  const row = (label: string, value: string) =>
    `<tr><td style="padding:6px 12px 6px 0;color:#55565a;white-space:nowrap;vertical-align:top">${label}</td><td style="padding:6px 0;color:#111113">${value}</td></tr>`;
  const html = `
  <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#111113">
    <h2 style="margin:0 0 4px">Nuevo postulante recibido</h2>
    <p style="margin:0 0 16px;color:#55565a">${escapeHtml(POSITION)}</p>
    <table style="border-collapse:collapse;font-size:14px">
      ${row("Nombre", escapeHtml(fullName))}
      ${row("Edad", `${data.age} años`)}
      ${row("Celular", escapeHtml(data.phone))}
      ${row("Experiencia previa", data.experience ? escapeHtml(data.experience).replace(/\n/g, "<br>") : "<em>Sin experiencia indicada</em>")}
    </table>
    <p style="margin:20px 0">
      <a href="${escapeHtml(data.cvUrl)}" style="background:#00a3e0;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;font-weight:bold">Ver CV</a>
    </p>
    <p style="margin:0 0 20px"><a href="https://megaprinter.ec/admin/postulantes" style="color:#0079a8">Ver todos los postulantes en el panel</a></p>
    <p style="font-size:12px;color:#85868c">El CV también va adjunto a este correo.</p>
  </div>`;
  return { to: storeRecipients(), subject: `Nuevo postulante: ${fullName} (${POSITION})`, html };
}
