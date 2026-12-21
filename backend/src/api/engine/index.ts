import { EngineStatusDTO } from './EngineStatusDTO';
import { MarketAnalysisDTO } from './MarketAnalysisDTO';
import { SignalDTO } from './SignalDTO';

export * from './EngineStatusDTO';
export * from './MarketAnalysisDTO';
export * from './SignalDTO';
export * from './StrategyManifestDTO';
export * from './EngineAPIService';
export * from './AnalysisSnapshotMapper';

export interface AndroidIntegrationContract {
  engineStatus: EngineStatusDTO;
  marketAnalysis: MarketAnalysisDTO;
  tradingSignal: SignalDTO | null;
}

