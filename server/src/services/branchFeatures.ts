// What each branch's devotees may do. Brick records and raising receipts belong to the Vizag temple
// today; Kakinada and Rajahmundry start without them, and the admin switches them on per branch.
//
// Only devotees are held to this - they are the ones who raise receipts and add brick records in the
// field. The check is on the server, so hiding a button is never the only thing standing in the way.

import type { NextFunction, Request, Response } from 'express';
import pool from '../db/pool';

export type Feature = 'bricks' | 'receipts';

export interface Features {
  bricks: boolean;
  receipts: boolean;
}

/** The features of the branch this signed-in user's devotee record belongs to. */
export async function featuresFor(userId: string): Promise<Features> {
  const r = await pool.query(
    `SELECT b.allow_bricks, b.allow_receipts
       FROM devotees d JOIN branches b ON b.code = d.branch
      WHERE d.user_id = $1`,
    [userId]
  );
  const row = r.rows[0] as { allow_bricks: boolean; allow_receipts: boolean } | undefined;
  return { bricks: !!row?.allow_bricks, receipts: !!row?.allow_receipts };
}

const WORDS: Record<Feature, string> = { bricks: 'Brick records', receipts: 'Receipts' };

/** Refuse a devotee whose branch has the feature off. Anyone who is not a devotee passes through. */
export function requireFeature(feature: Feature) {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (req.user?.role !== 'devotee') return next();
    try {
      const f = await featuresFor(req.user.userId);
      if (!f[feature]) {
        return res.status(403).json({ error: `${WORDS[feature]} are not switched on for your branch.` });
      }
      next();
    } catch (err) {
      console.error('branchFeatures error:', err);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  };
}
