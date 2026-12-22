import { apiRequest } from "./api";

/**
 * Request a server-side Google Sheets sync for an attendance record.
 * Spreadsheet identifiers and service-account credentials remain on the backend.
 */
export async function syncAttendanceToGoogleSheet(lectureId: string): Promise<boolean> {
  await apiRequest("/api/integrations/sheets", {
    method: "POST",
    body: { lectureId },
  });
  return true;
}
