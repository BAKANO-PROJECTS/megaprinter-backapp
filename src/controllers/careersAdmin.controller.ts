import { NextFunction, Request, Response } from "express";
import { APPLICATION_STATUSES, JobApplicationModel } from "../models/jobApplication.model";
import { cvDownloadUrl } from "../services/careers.service";

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Panel: postulantes, más nuevos primero. Filtros: ?status= y ?search= (nombre o celular). */
export async function listApplications(req: Request, res: Response, next: NextFunction) {
  try {
    const status = String(req.query.status || "");
    const search = String(req.query.search || "").trim().slice(0, 80);
    const filter: Record<string, unknown> = {};
    if ((APPLICATION_STATUSES as readonly string[]).includes(status)) filter.status = status;
    if (search) {
      const pattern = new RegExp(escapeRegex(search), "i");
      filter.$or = [{ firstName: pattern }, { lastName: pattern }, { phone: pattern }];
    }
    const [items, counts] = await Promise.all([
      JobApplicationModel.find(filter).sort({ createdAt: -1 }).limit(300).lean(),
      JobApplicationModel.aggregate([{ $group: { _id: "$status", total: { $sum: 1 } } }]),
    ]);
    res.json({
      items: items.map(({ _id, cv, ...rest }) => ({ ...rest, id: String(_id), cvFileName: cv?.fileName || "" })),
      counts: Object.fromEntries(counts.map((row) => [row._id || "nuevo", row.total])),
    });
  } catch (error) {
    next(error);
  }
}

/** Cambia el estado (revisado, contactado, descartado o de vuelta a nuevo). */
export async function updateApplicationStatus(req: Request, res: Response, next: NextFunction) {
  try {
    const status = String(req.body?.status || "");
    if (!(APPLICATION_STATUSES as readonly string[]).includes(status)) return res.status(400).json({ error: "Estado no válido" });
    const updated = await JobApplicationModel.findByIdAndUpdate(req.params.id, { status }, { new: true }).lean();
    if (!updated) return res.status(404).json({ error: "Postulante no encontrado" });
    res.json({ id: String(updated._id), status: updated.status });
  } catch (error) {
    next(error);
  }
}

/** Enlace firmado y temporal al CV para abrirlo desde el panel. */
export async function getApplicationCvUrl(req: Request, res: Response, next: NextFunction) {
  try {
    const application = await JobApplicationModel.findById(req.params.id).select("cv").lean();
    if (!application?.cv?.publicId) return res.status(404).json({ error: "CV no encontrado" });
    res.json({ url: cvDownloadUrl(application.cv.publicId) });
  } catch (error) {
    next(error);
  }
}
