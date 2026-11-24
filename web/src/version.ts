import { useQuery } from '@tanstack/react-query';
import { api } from './api';

/**
 * 版本号。唯一来源是 package.json，服务端通过 /api/health 暴露出来，
 * 前端不在本地写死，避免"网页显示 0.0.1、服务端其实是别的版本"。
 */
export function useVersion(): string {
  const { data } = useQuery({
    queryKey: ['health'],
    queryFn: () => api.get<{ version?: string }>('/health'),
    staleTime: Infinity,
    retry: false,
  });
  return data?.version ?? '';
}
