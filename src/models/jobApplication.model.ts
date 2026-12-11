import { Schema, model } from "mongoose";

/** Postulación de /trabaja-con-nosotros (asesor de ventas y atención al cliente). */
const jobApplicationSchema = new Schema(
  {
    firstName: { type: String, required: true, trim: true, maxlength: 80 },
    lastName: { type: String, required: true, trim: true, maxlength: 80 },
    age: { type: Number, required: true, min: 16, max: 80 },
    phone: { type: String, required: true, trim: true, maxlength: 30 },
    position: { type: String, default: "Asesor de ventas y atención al cliente" },
    experience: { type: String, default: "", trim: true, maxlength: 2000 },
    cv: {
      url: { type: String, required: true },
      publicId: { type: String, required: true },
      fileName: { type: String, default: "" },
    },
    // Llave del enlace "Ver CV" del correo: Cloudinary no entrega PDFs públicos en esta cuenta.
    viewToken: { type: String, required: true, select: false },
    emailSent: { type: Boolean, default: false },
  },
  { timestamps: true },
);

export const JobApplicationModel = model("JobApplication", jobApplicationSchema);
