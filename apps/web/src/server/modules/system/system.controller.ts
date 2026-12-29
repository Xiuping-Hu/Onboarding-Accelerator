import type { Controller } from '../../core/http/controller';
import { httpResult } from '../../core/http/httpResult';
import { isHobbyProfile } from '../../deploymentProfile';
import { toMetricsResponseDto } from './system.dto';
import type { SystemService } from './system.service';

export function createSystemController(service: SystemService) {
  const health: Controller = () =>
    httpResult.json(service.getHealth(), 200, {
      'x-deployment-profile': isHobbyProfile() ? 'hobby' : 'standard',
      'cache-control': 'no-store',
    });
  const ready: Controller = async () => httpResult.json(await service.getReadiness());
  const metrics: Controller = () => httpResult.json(toMetricsResponseDto(service.getMetrics()));
  return { health, ready, metrics };
}
