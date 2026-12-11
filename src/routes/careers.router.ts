import { Router } from "express";
import multer from "multer";
import { createApplication, viewCv } from "../controllers/careers.controller";
import { CustomError } from "../errors/customError.error";
import { requireAdmin } from "../middlewares/admin.middleware";
import { getApplicationCvUrl, listApplications, updateApplicationStatus } from "../controllers/careersAdmin.controller";

const router = Router();

const ALLOWED = /\.(pdf|doc|docx)$/i;

// Vercel corta el cuerpo de la petición en 4.5 MB: el CV no puede pasar de 4 MB.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 4 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, callback) => {
    if (ALLOWED.test(file.originalname)) return callback(null, true);
    callback(new CustomError("Formato no admitido. Sube tu CV en PDF o Word (.doc, .docx).", 415));
  },
});

router.post("/apply", (req, res, next) => {
  upload.single("cv")(req, res, (error: any) => {
    if (error?.code === "LIMIT_FILE_SIZE") return next(new CustomError("Tu CV pesa más de 4 MB. Sube un archivo más liviano.", 413));
    if (error) return next(error);
    createApplication(req, res, next);
  });
});

router.get("/cv/:id", viewCv);

// Panel interno (solo admins).
router.get("/", requireAdmin, listApplications);
router.patch("/:id", requireAdmin, updateApplicationStatus);
router.get("/:id/cv-url", requireAdmin, getApplicationCvUrl);

export default router;
