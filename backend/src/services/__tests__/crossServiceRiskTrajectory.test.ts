import { query } from '../../config/database';
import { captureCrossServiceRiskTrajectory, getCrossServiceRiskTrajectory, toObservation } from '../crossServiceRiskTrajectory.service';
import { computeTrajectory } from '../trajectory.service';
jest.mock('../../config/database', () => ({ query: jest.fn() }));
const db = query as jest.Mock;
beforeEach(() => db.mockReset());
describe('cross-service risk trajectory projection', () => {
  it('does not relabel absent evidence as stable', () => {
    expect(toObservation('id', computeTrajectory([0,0,0,0], []))).toEqual({ id:'id', direction:'Insufficient evidence' });
  });
  it('uses canonical engine direction without a second scoring model', () => {
    for (const points of [[1,1,5,5],[5,5,1,1],[1,1,1,1]]) {
      const tr = computeTrajectory(points, []);
      expect(toObservation('id',tr).direction).toBe(tr.direction);
    }
  });
  it('captures immutable UK-day history, active risks, tenant-safe service joins and explicit empty service rows', async () => {
    db.mockResolvedValue({rows:[]});
    await captureCrossServiceRiskTrajectory([{id:'id',direction:'Deteriorating'}]);
    const [sql,args] = db.mock.calls[0];
    expect(sql).toContain("Europe/London");
    expect(sql).toContain('WHERE r.is_active');
    expect(sql).toContain('h.company_id=r.company_id');
    expect(sql).toContain('r.company_id=s.company_id');
    expect(sql).toContain("'[]'::jsonb");
    expect(sql).toContain('ON CONFLICT (company_id,snapshot_date) DO NOTHING');
    expect(JSON.parse(args[0])).toEqual([{id:'id',direction:'Deteriorating'}]);
  });
  it('retains missing captures as null and observed empty services as zero-risk records', async () => {
    const rows = [{date:'2026-12-14',capturedAt:null,services:null},
      {date:'2026-12-15',capturedAt:'2026-12-15T01:00Z',services:[{id:'h',name:'Service',risks:[]}]}];
    db.mockResolvedValue({rows});
    const result = await getCrossServiceRiskTrajectory('tenant-a',30);
    expect(db.mock.calls[0][0]).toContain('s.company_id=$1');
    expect(db.mock.calls[0][1]).toEqual(['tenant-a',30]);
    expect(result.observations).toEqual(rows);
  });
});
