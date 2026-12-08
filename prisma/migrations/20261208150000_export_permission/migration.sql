-- Exporting data (CSV) is its own permission; no existing role gets it (owner holds every permission).
ALTER TYPE "AdminPermission" ADD VALUE IF NOT EXISTS 'EXPORT_DATA';
