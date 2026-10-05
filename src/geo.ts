/**
 * Country lookup from a local MMDB file (DB-IP "IP to Country Lite" or a GeoLite2 country database).
 * No network calls: the file is read once and reopened when it changes (monthly updates).
 */
import fs from 'node:fs';
import { Reader, type CountryResponse } from 'mmdb-lib';

export interface GeoResult { country: string | null; continent: string | null }

export class GeoLookup {
  private reader: Reader<CountryResponse> | null = null;
  private mtime = -1;
  private checkedAt = 0;

  constructor(private readonly file: string | undefined, private readonly checkEveryMs = 60_000) { this.reload(true); }

  get ready(): boolean { return !!this.reader; }

  reload(force = false): void {
    if (!this.file) return;
    const now = Date.now();
    if (!force && now - this.checkedAt < this.checkEveryMs) return;
    this.checkedAt = now;
    let st: fs.Stats;
    try { st = fs.statSync(this.file); } catch { if (this.reader || force) console.error(`geo: database not found at ${this.file}; countries stay unknown`); this.reader = null; this.mtime = -1; return; }
    if (st.mtimeMs === this.mtime) return;
    try {
      this.reader = new Reader<CountryResponse>(fs.readFileSync(this.file));
      this.mtime = st.mtimeMs;
    } catch (e) {
      console.error(`geo: cannot read ${this.file}: ${(e as Error).message}`);
      this.reader = null;
    }
  }

  lookup(ip: string): GeoResult {
    this.reload();
    if (!this.reader) return { country: null, continent: null };
    try {
      const r = this.reader.get(ip);
      return { country: r?.country?.iso_code ?? null, continent: r?.continent?.code ?? null };
    } catch { return { country: null, continent: null }; }
  }
}
