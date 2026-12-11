import { NextFunction, Request, Response } from "express";
import axios from "axios";
import crypto from "crypto";
import { JobApplicationModel } from "../models/jobApplication.model";
import { POSITION, buildApplicationEmail, cvDownloadUrl, uploadCv } from "../services/careers.service";
import { slugify } from "../utils/slugify";

const clean = (value: unknown, max: number) => String(value ?? "").trim().slice(0, max);

/** Envía la alerta con el CV adjunto vía Resend. Nunca lanza. */
async function notifyTeam(mail: ReturnType<typeof buildApplicationEmail>, file: Express.Multer.File) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return false;
  try {
    await axios.post(
      "https://api.resend.com/emails",
      {
        from: process.env.EMAIL_FROM || "Megaprinter Web <onboarding@resend.dev>",
        to: mail.to,
        subject: mail.subject,
        html: mail.html,
        attachments: [{ filename: file.originalname || "cv.pdf", content: file.buffer.toString("base64") }],
      },
      { headers: { Authorization: `Bearer ${apiKey}` }, timeout: 15000 },
    );
    return true;
  } catch (error: any) {
    console.error(`[postulaciones] correo no enviado: ${error?.response?.data?.message || error?.message}`);
    return false;
  }
}

export async function createApplication(req: Request, res: Response, next: NextFunction) {
  try {
    // Trampa para bots: un campo oculto que una persona nunca llena.
    if (clean(req.body?.website, 200)) return res.status(201).json({ ok: true });

    const firstName = clean(req.body?.firstName, 80);
    const lastName = clean(req.body?.lastName, 80);
    const phone = clean(req.body?.phone, 30);
    const experience = clean(req.body?.experience, 2000);
    const age = Number(req.body?.age);
    const file = req.file;
    // Multer entrega el nombre en latin1: sin esto "días.pdf" llegaba como "diÌas.pdf".
    if (file) file.originalname = Buffer.from(file.originalname, "latin1").toString("utf8").normalize("NFC");

    const errors: string[] = [];
    if (!firstName) errors.push("Escribe tu nombre");
    if (!lastName) errors.push("Escribe tu apellido");
    if (!Number.isInteger(age) || age < 16 || age > 80) errors.push("Escribe una edad válida (16 a 80 años)");
    if (phone.replace(/\D/g, "").length < 7) errors.push("Escribe un número de celular válido");
    if (!file) errors.push("Adjunta tu CV en PDF o Word");
    if (errors.length) return res.status(400).json({ error: errors.join(". "), errors });

    const upload = await uploadCv(file!, slugify(`${firstName}-${lastName}`) || "cv");
    const viewToken = crypto.randomBytes(24).toString("hex");
    const application = await JobApplicationModel.create({
      viewToken, firstName, lastName, age, phone, experience, position: POSITION,
      cv: { url: upload.secure_url, publicId: upload.public_id, fileName: file!.originalname },
    });

    const host = req.get("host") || "";
    const base = `${host.startsWith("localhost") ? "http" : "https"}://${host}`;
    const cvUrl = `${base}/api/careers/cv/${application._id}?token=${viewToken}`;
    const emailSent = await notifyTeam(buildApplicationEmail({ firstName, lastName, age, phone, experience, cvUrl }), file!);
    if (emailSent) await JobApplicationModel.updateOne({ _id: application._id }, { emailSent: true });

    res.status(201).json({ ok: true, message: "Recibimos tu postulación. Pronto nos pondremos en contacto contigo." });
  } catch (error) {
    next(error);
  }
}

/** "Ver CV" del correo: valida la llave y redirige a un enlace firmado de Cloudinary. */
export async function viewCv(req: Request, res: Response, next: NextFunction) {
  try {
    const token = String(req.query.token || "");
    const application = await JobApplicationModel.findById(req.params.id).select("+viewToken cv").lean();
    if (!application || !token || application.viewToken !== token) return res.status(404).json({ error: "CV no encontrado" });
    res.redirect(302, cvDownloadUrl(application.cv!.publicId));
  } catch (error) {
    next(error);
  }
}
