import { runDoctorUseCase } from "../../../app/use-cases/doctor/run-doctor-use-case.js";
import { presentDoctorReport } from "../../presenters/doctor-presenter.js";
import { runMemoryDoctorUseCase } from "../../../app/use-cases/doctor/run-memory-doctor-use-case.js";
import { presentMemoryDoctorResult } from "../../presenters/memory-doctor-presenter.js";

export async function cmdDoctorMemory({ format = "text" } = {}) {
  const result = await runMemoryDoctorUseCase();
  presentMemoryDoctorResult(result, { format });
}

export async function cmdDoctor(profileOverride) {
  const report = await runDoctorUseCase({ profileOverride });
  presentDoctorReport(report);
}
