'use client';

import { createContext, useContext } from 'react';

export const DashboardReadOnly = createContext(false);
export const useDashboardReadOnly = () => useContext(DashboardReadOnly);
