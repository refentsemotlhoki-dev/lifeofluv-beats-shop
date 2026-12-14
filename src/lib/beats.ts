import beatsData from "@/data/beats.json";
import type { Beat } from "@/data/beats";

const CATALOG: Beat[] = beatsData as Beat[];

export async function getBeats(): Promise<Beat[]> {
  return CATALOG;
}

export async function getLatestBeats(limit: number): Promise<Beat[]> {
  return CATALOG.slice(0, limit);
}

export async function getBeat(slug: string): Promise<Beat | undefined> {
  return CATALOG.find((beat) => beat.slug === slug);
}
