import { User, Store, ReportData, UserRole, InventoryItem, InventoryUnit, PosTransaction, GeneralExpense, ActivityLog, UnitStatus, CartItem } from '../types';
import { supabase } from './supabaseClient';
import { v4 as uuidv4 } from 'uuid';

// Supabase/PostgREST caps every response at 1000 rows. A plain select('*') silently drops
// everything past that — e.g. once reports passed 1000 rows, the newest ones vanished from
// Reports History while the store+date existence check (a filtered query) still found them.
const PAGE_SIZE = 1000;
const fetchAllRows = async (table: string): Promise<{ data: any[]; error: any }> => {
  const all: any[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from(table)
      .select('*')
      .order('id', { ascending: true }) // unique column => stable pages, no skips/duplicates
      .range(from, from + PAGE_SIZE - 1);
    if (error) return { data: [], error };
    if (!data || data.length === 0) break;
    all.push(...data);
    if (data.length < PAGE_SIZE) break;
  }
  return { data: all, error: null };
};

const BARCODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const mapInventoryUnit = (row: any): InventoryUnit => ({
  id: row.id,
  inventoryId: row.inventory_id,
  storeId: row.store_id,
  barcode: row.barcode,
  status: row.status as UnitStatus,
  transactionId: row.transaction_id || undefined,
  soldAt: row.sold_at ? new Date(row.sold_at).getTime() : undefined,
  createdAt: row.created_at ? new Date(row.created_at).getTime() : Date.now(),
});

const generateBarcodeValue = (seq: number): string => {
  let segment = '';
  for (let i = 0; i < 6; i++) {
    segment += BARCODE_CHARS[Math.floor(Math.random() * BARCODE_CHARS.length)];
  }
  return `PT-${segment}-${String(seq).padStart(4, '0')}`;
};

const KEYS = {
  USERS: 'cfs_users',
  CURRENT_USER: 'cfs_current_user',
  POS_TRANSACTIONS: 'cfs_pos_transactions',
  TRANSACTION_CATEGORIES: 'cfs_transaction_categories',
  EXPENSE_CATEGORIES: 'cfs_expense_categories',
};

const seedData = () => {
  const users = JSON.parse(localStorage.getItem(KEYS.USERS) || '[]');
  if (!users.find((u: User) => u.username === 'admin')) {
    const adminUser: User = { 
      id: 'u_admin', 
      username: 'admin', 
      password: '950421', 
      name: 'Boss Manager', 
      role: UserRole.ADMIN,
      permissions: ['dashboard', 'analytics', 'reports', 'expenses', 'entry', 'pos', 'inventory', 'transactions', 'daily-time-record', 'manage-stores', 'manage-users'] 
    };
    users.push(adminUser);
    localStorage.setItem(KEYS.USERS, JSON.stringify(users));
  }
};
seedData();

export const storageService = {
  login: async (username: string, password?: string): Promise<User | null> => {
    // Check seeded/local users first
    const users = JSON.parse(localStorage.getItem(KEYS.USERS) || '[]');
    const localUser = users.find((u: User) => u.username === username);
    if (localUser && (!localUser.password || localUser.password === password)) {
      sessionStorage.setItem(KEYS.CURRENT_USER, JSON.stringify(localUser));
      return localUser;
    }

    // Fallback: check Supabase users table for active user
    try {
      const { data, error } = await supabase.from('users').select('*').eq('username', username).maybeSingle();
      if (error) {
        console.error('Error looking up user during login:', error);
        return null;
      }
      if (!data) return null;

      const appUser: User = {
        id: data.id,
        username: data.username,
        name: data.name,
        role: data.role,
        storeId: data.store_id || data.storeId || data.storeid,
        status: data.status,
        password: data.password,
        permissions: data.permissions || []
      };

      // If password is set in DB, validate it (plain-text comparison expected here)
      if (appUser.password && password && appUser.password !== password) {
        return null;
      }

      // Accept user (no password provided or matches)
      sessionStorage.setItem(KEYS.CURRENT_USER, JSON.stringify(appUser));
      
      // Log login activity (fire and forget)
      storageService.logActivity('Login', 'User logged in', appUser.id, appUser.name);
      
      return appUser;
    } catch (e) {
      console.error('Login fallback failed:', e);
      return null;
    }
  },
  saveSessionUser: (user: User) => sessionStorage.setItem(KEYS.CURRENT_USER, JSON.stringify(user)),
  logout: () => sessionStorage.removeItem(KEYS.CURRENT_USER),
  getCurrentUser: (): User | null => {
    const u = sessionStorage.getItem(KEYS.CURRENT_USER);
    return u ? JSON.parse(u) : null;
  },
  fetchStores: async (): Promise<Store[]> => {
    const CACHE_KEY = 'cfs_stores_cache';
    
    // Retry logic: try up to 3 times with short delay
    let lastError: any = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const { data, error } = await supabase.from('stores').select('*');
        if (error) {
          console.error(`Error fetching stores (attempt ${attempt}/3):`, error);
          lastError = error;
          if (attempt < 3) await new Promise(r => setTimeout(r, 500 * attempt));
          continue;
        }
        
        // RLS may silently return empty — if we previously had stores cached
        // and now get 0 results, retry before giving up
        if ((!data || data.length === 0) && attempt < 3) {
          const cached = localStorage.getItem(CACHE_KEY);
          if (cached) {
            const cachedStores = JSON.parse(cached);
            if (cachedStores.length > 0) {
              console.warn(`fetchStores: got 0 stores from DB but cache has ${cachedStores.length} — retrying (attempt ${attempt}/3)`);
              await new Promise(r => setTimeout(r, 500 * attempt));
              continue;
            }
          }
        }
        
        const stores: Store[] = data || [];
        
        // Cache to localStorage for fallback
        if (stores.length > 0) {
          localStorage.setItem(CACHE_KEY, JSON.stringify(stores));
        }
        
        return stores;
      } catch (e) {
        console.error(`fetchStores unexpected error (attempt ${attempt}/3):`, e);
        lastError = e;
        if (attempt < 3) await new Promise(r => setTimeout(r, 500 * attempt));
      }
    }
    
    // All retries failed — use localStorage cache as fallback
    console.warn('fetchStores: all retries failed, using localStorage cache');
    const cached = localStorage.getItem(CACHE_KEY);
    if (cached) {
      try {
        const cachedStores = JSON.parse(cached);
        if (cachedStores.length > 0) {
          console.log(`fetchStores: returning ${cachedStores.length} cached stores`);
          return cachedStores;
        }
      } catch (e) { /* ignore parse errors */ }
    }
    
    return [];
  },
  addStore: async (store: Store) => {
    const { error } = await supabase.from('stores').insert([store]);
    if (error) throw error;
    // Update localStorage cache so stores appear immediately even if next fetch has RLS issues
    try {
      const cached = JSON.parse(localStorage.getItem('cfs_stores_cache') || '[]');
      cached.push(store);
      localStorage.setItem('cfs_stores_cache', JSON.stringify(cached));
    } catch (e) { /* ignore cache error */ }
  },
  deleteStore: async (storeId: string) => {
    const { error } = await supabase.from('stores').delete().eq('id', storeId);
    if (error) throw error;
    // Update localStorage cache
    try {
      const cached = JSON.parse(localStorage.getItem('cfs_stores_cache') || '[]');
      localStorage.setItem('cfs_stores_cache', JSON.stringify(cached.filter((s: Store) => s.id !== storeId)));
    } catch (e) { /* ignore */ }
  },
  deleteStoreAndData: async (storeId: string) => {
    // Delete related data first (manual cascade)
    await supabase.from('users').delete().eq('store_id', storeId);
    await supabase.from('inventory').delete().eq('store_id', storeId);
    await supabase.from('reports').delete().eq('store_id', storeId);
    await supabase.from('transactions').delete().eq('store_id', storeId);
    await supabase.from('general_expenses').delete().eq('store_id', storeId);
    
    // Finally delete the store
    const { error } = await supabase.from('stores').delete().eq('id', storeId);
    if (error) throw error;
    // Update localStorage cache
    try {
      const cached = JSON.parse(localStorage.getItem('cfs_stores_cache') || '[]');
      localStorage.setItem('cfs_stores_cache', JSON.stringify(cached.filter((s: Store) => s.id !== storeId)));
    } catch (e) { /* ignore */ }
  },
  fetchUsers: async (): Promise<User[]> => {
    const CACHE_KEY = 'cfs_users_cache';
    
    // Retry logic: try up to 3 times with short delay
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const { data, error } = await supabase.from('users').select('*');
        if (error) {
          console.error(`Error fetching users (attempt ${attempt}/3):`, error);
          if (attempt < 3) { await new Promise(r => setTimeout(r, 500 * attempt)); continue; }
          break;
        }
        
        // RLS may silently return empty — retry if we have a cache and got 0 results
        if ((!data || data.length === 0) && attempt < 3) {
          const cached = localStorage.getItem(CACHE_KEY);
          if (cached) {
            const cachedUsers = JSON.parse(cached);
            if (cachedUsers.length > 0) {
              console.warn(`fetchUsers: got 0 users from DB but cache has ${cachedUsers.length} — retrying (attempt ${attempt}/3)`);
              await new Promise(r => setTimeout(r, 500 * attempt));
              continue;
            }
          }
        }
        
        const users: User[] = (data || []).map((u: any) => ({
          id: u.id, username: u.username, name: u.name, role: u.role,
          storeId: u.store_id, status: u.status, password: u.password,
          permissions: u.permissions || []
        }));
        
        // Cache for fallback
        if (users.length > 0) {
          localStorage.setItem(CACHE_KEY, JSON.stringify(users));
        }
        
        return users;
      } catch (e) {
        console.error(`fetchUsers unexpected error (attempt ${attempt}/3):`, e);
        if (attempt < 3) { await new Promise(r => setTimeout(r, 500 * attempt)); continue; }
      }
    }
    
    // All retries failed — use localStorage cache
    console.warn('fetchUsers: all retries failed, using localStorage cache');
    const cached = localStorage.getItem(CACHE_KEY);
    if (cached) {
      try {
        const cachedUsers = JSON.parse(cached);
        if (cachedUsers.length > 0) return cachedUsers;
      } catch (e) { /* ignore */ }
    }
    
    return [];
  },
  fetchReports: async (): Promise<ReportData[]> => {
    const { data, error } = await fetchAllRows('reports');
    if (error) { console.error('Error fetching reports:', error); return []; }
    console.log('storageService.fetchReports returned', (data || []).length, 'rows');
    return (data || []).map((r: any) => ({
      id: r.id, storeId: r.store_id, userId: r.user_id, date: r.date, timestamp: r.timestamp || Date.parse(r.date),
      sodGpo: Number(r.sod_gpo || 0), sodGcash: Number(r.sod_gcash || 0), sodPettyCash: Number(r.sod_petty_cash || 0), sodPettyCashNote: r.sod_petty_cash_note,
      // Mapped fundIn/cashAtm (handle older records by defaulting to 0)
      fundIns: 0, // Deprecated
      fundIn: Number(r.fund_in || 0),
      cashAtm: Number(r.cash_atm || 0),
      customSales: r.custom_sales || [], posSalesDetails: r.pos_sales_details || [],
      bankTransferFees: Number(r.bank_transfer_fees || 0), operationalExpenses: Number(r.operational_expenses || 0), operationalExpensesNote: r.operational_expenses_note,
      expenses: r.expenses || [],
      eodGpo: Number(r.eod_gpo || 0), eodGcash: Number(r.eod_gcash || 0), eodActualCash: Number(r.eod_actual_cash || 0),
      gcashNotebook: r.gcash_notebook !== null && r.gcash_notebook !== undefined ? Number(r.gcash_notebook) : undefined,
      totalStartFund: Number(r.total_start_fund || 0), totalEndAssets: Number(r.total_end_assets || 0), totalNetSales: Number(r.total_net_sales || 0),
      totalExpenses: Number(r.total_expenses || 0), theoreticalGrowth: Number(r.theoretical_growth || 0), recordedProfit: Number(r.recorded_profit || 0),
      discrepancy: Number(r.discrepancy || 0), status: r.status, notes: r.notes
    }));
  },
  saveReport: async (report: ReportData) => {
    const dbReport = {
      id: report.id,
      store_id: report.storeId, user_id: report.userId, date: report.date, timestamp: report.timestamp,
      sod_gpo: report.sodGpo, sod_gcash: report.sodGcash, sod_petty_cash: report.sodPettyCash, sod_petty_cash_note: report.sodPettyCashNote,
      // Save new fields
      fund_in: report.fundIn,
      cash_atm: report.cashAtm,
      fund_ins: 0, // Deprecated
      custom_sales: report.customSales, pos_sales_details: report.posSalesDetails,
      bank_transfer_fees: report.bankTransferFees, operational_expenses: report.operationalExpenses, operational_expenses_note: report.operationalExpensesNote,
      expenses: report.expenses,
      eod_gpo: report.eodGpo, eod_gcash: report.eodGcash, eod_actual_cash: report.eodActualCash,
      gcash_notebook: report.gcashNotebook, total_start_fund: report.totalStartFund, total_end_assets: report.totalEndAssets,
      total_net_sales: report.totalNetSales, total_expenses: report.totalExpenses, theoretical_growth: report.theoreticalGrowth,
      recorded_profit: report.recordedProfit, discrepancy: report.discrepancy, status: report.status, notes: report.notes
    };
    // Use upsert so saving an existing report updates it, while new reports are inserted
    const { error } = await supabase.from('reports').upsert([dbReport], { onConflict: 'id' });
    if (error) { console.error('Error saving report:', error); throw error; }

    // IMPORTANT: Do NOT auto-link pending POS txs here.
    // Editing/saving an existing report used to steal all report_id=null txs for that store+date
    // without writing them into pos_sales_details — making Create New Report look empty.
    // Linking is done only by markPosTransactionsAsReported() when submitting a NEW report.
  },
  getReportForStoreDate: async (storeId: string, date: string): Promise<ReportData | null> => {
    const { data, error } = await supabase
      .from('reports')
      .select('*')
      .eq('store_id', storeId)
      .eq('date', date)
      .order('timestamp', { ascending: false })
      .limit(1);
    if (error) { console.error('Error fetching report for store/date:', error); return null; }
    const r = (data || [])[0];
    if (!r) return null;
    return {
      id: r.id, storeId: r.store_id, userId: r.user_id, date: r.date, timestamp: r.timestamp || Date.parse(r.date),
      sodGpo: Number(r.sod_gpo || 0), sodGcash: Number(r.sod_gcash || 0), sodPettyCash: Number(r.sod_petty_cash || 0), sodPettyCashNote: r.sod_petty_cash_note,
      fundIns: 0,
      fundIn: Number(r.fund_in || 0),
      cashAtm: Number(r.cash_atm || 0),
      customSales: r.custom_sales || [], posSalesDetails: r.pos_sales_details || [],
      bankTransferFees: Number(r.bank_transfer_fees || 0), operationalExpenses: Number(r.operational_expenses || 0), operationalExpensesNote: r.operational_expenses_note,
      expenses: r.expenses || [],
      eodGpo: Number(r.eod_gpo || 0), eodGcash: Number(r.eod_gcash || 0), eodActualCash: Number(r.eod_actual_cash || 0),
      gcashNotebook: r.gcash_notebook !== null && r.gcash_notebook !== undefined ? Number(r.gcash_notebook) : undefined,
      totalStartFund: Number(r.total_start_fund || 0), totalEndAssets: Number(r.total_end_assets || 0), totalNetSales: Number(r.total_net_sales || 0),
      totalExpenses: Number(r.total_expenses || 0), theoreticalGrowth: Number(r.theoretical_growth || 0), recordedProfit: Number(r.recorded_profit || 0),
      discrepancy: Number(r.discrepancy || 0), status: r.status, notes: r.notes
    };
  },
  /** Rebuild report.posSalesDetails from transactions linked to this report (recovers stolen/empty POS). */
  syncPosSalesDetailsFromLinkedTransactions: async (reportId: string): Promise<CartItem[]> => {
    const { data, error } = await supabase
      .from('transactions')
      .select('items')
      .eq('report_id', reportId)
      .eq('status', 'COMPLETED');
    if (error) { console.error('Error loading linked POS txs for report:', error); return []; }

    const items: CartItem[] = [];
    (data || []).forEach((tx: any) => {
      if (Array.isArray(tx.items)) {
        tx.items.forEach((item: CartItem) => items.push({ ...item }));
      }
    });

    if (items.length > 0) {
      const { error: updateError } = await supabase
        .from('reports')
        .update({ pos_sales_details: items })
        .eq('id', reportId);
      if (updateError) console.error('Error syncing pos_sales_details onto report:', updateError);
    }
    return items;
  },
  deleteReport: async (reportId: string) => {
      // Unlink POS transactions first so they reappear as pending when creating a new report.
      // Without this, txs keep a deleted report_id and getPosTransactions (report_id IS NULL) skips them.
      const { error: unlinkError } = await supabase
        .from('transactions')
        .update({ report_id: null })
        .eq('report_id', reportId);
      if (unlinkError) console.error('Error unlinking transactions from deleted report:', unlinkError);

      const { error } = await supabase.from('reports').delete().eq('id', reportId);
      if (error) throw error;
  },
  getInventory: async (): Promise<InventoryItem[]> => {
    // Fetch all inventory using pagination to bypass the 1000 row limit
    let allData: any[] = [];
    let from = 0;
    const batchSize = 1000;
    
    while (true) {
      const { data, error } = await supabase
        .from('inventory')
        .select('*')
        .range(from, from + batchSize - 1)
        .order('category', { ascending: true })
        .order('name', { ascending: true });
      
      if (error) { 
        console.error('Error fetching inventory:', error.message); 
        break; 
      }
      
      if (!data || data.length === 0) break;
      
      allData = [...allData, ...data];
      console.log(`📦 Fetched batch: ${from} to ${from + data.length - 1}, total so far: ${allData.length}`);
      
      if (data.length < batchSize) break; // Last batch
      from += batchSize;
    }
    
    // Debug: Check raw data from Supabase
    console.log('🗄️ Total inventory from Supabase:', allData.length, 'items');
    const walletRaw = allData.filter((i: any) => i.category?.toLowerCase() === 'wallet');
    console.log('🔍 Raw Wallet items from DB:', walletRaw.length, walletRaw);
    
    return allData.map((i: any) => ({
        id: i.id, storeId: i.store_id, name: i.name, cost: Number(i.cost), price: Number(i.price), stock: Number(i.stock),
        category: i.category || '', isHidden: i.is_hidden
    }));
  },
  addInventoryItem: async (item: InventoryItem): Promise<{ success: boolean; error?: any }> => {
    try {
      console.log('📝 Adding inventory item:', item);
      
      // Verify store exists
      const { data: storeExists, error: storeError } = await supabase.from('stores').select('id').eq('id', item.storeId).single();
      if (storeError || !storeExists) {
        console.error('❌ Store not found:', item.storeId);
        return { success: false, error: { message: `Store ${item.storeId} does not exist` } };
      }
      
      const insertPayload = {
        id: item.id,
        store_id: item.storeId,
        name: item.name,
        cost: item.cost,
        price: item.price,
        stock: item.stock,
        category: item.category && item.category.trim() ? item.category : null,
        is_hidden: item.isHidden || false
      };
      console.log('📤 Insert payload:', insertPayload);
      const { error } = await supabase.from('inventory').insert([insertPayload]);
      if (error) {
        console.error('❌ Error adding item:', error.message, error.details, error.code);
        const details = error.details ? ` (${error.details})` : '';
        const msg = error.code === 'PGRST116' ? 'Permission denied. RLS policy blocks insert.' : error.message;
        return { success: false, error: { message: msg + details } };
      }
      console.log('✅ Item added successfully');
      return { success: true };
    } catch (e: any) {
      console.error('❌ Unexpected error adding item:', e.message);
      return { success: false, error: { message: e.message } };
    }
  },
  updateInventoryItem: async (item: InventoryItem): Promise<{ success: boolean; error?: any }> => {
    try {
      console.log('✏️ Updating inventory item:', item);
      const updatePayload = {
        store_id: item.storeId,
        name: item.name,
        cost: item.cost,
        price: item.price,
        stock: item.stock,
        category: item.category && item.category.trim() ? item.category : null,
        is_hidden: item.isHidden || false
      };
      console.log('📤 Update payload:', updatePayload);
      const { error } = await supabase.from('inventory').update(updatePayload).eq('id', item.id);
      if (error) {
        console.error('❌ Error updating item:', error.message, error.details, error.code);
        const details = error.details ? ` (${error.details})` : '';
        const msg = error.code === 'PGRST116' ? 'Permission denied. RLS policy blocks update.' : error.message;
        return { success: false, error: { message: msg + details } };
      }
      console.log('✅ Item updated successfully');
      return { success: true };
    } catch (e: any) {
      console.error('❌ Unexpected error updating item:', e.message);
      return { success: false, error: { message: e.message } };
    }
  },
  updateInventoryStock: async (itemId: string, quantityChange: number) => {
    const { data: current } = await supabase.from('inventory').select('stock').eq('id', itemId).single();
    if (current) {
        const newStock = current.stock + quantityChange;
        await supabase.from('inventory').update({ stock: newStock }).eq('id', itemId);
    }
  },
  deleteInventoryItem: async (itemId: string) => {
    const { error } = await supabase.from('inventory').delete().eq('id', itemId);
    if (error) throw error;
  },

  getInventoryUnits: async (inventoryId: string, status?: UnitStatus): Promise<InventoryUnit[]> => {
    let query = supabase.from('inventory_units').select('*').eq('inventory_id', inventoryId).order('created_at', { ascending: true });
    if (status) query = query.eq('status', status);
    const { data, error } = await query;
    if (error) {
      console.error('Error fetching inventory units:', error.message);
      return [];
    }
    return (data || []).map(mapInventoryUnit);
  },

  getInventoryUnitCounts: async (inventoryId: string): Promise<{ available: number; sold: number; total: number }> => {
    const units = await storageService.getInventoryUnits(inventoryId);
    const available = units.filter(u => u.status === 'available').length;
    const sold = units.filter(u => u.status === 'sold').length;
    return { available, sold, total: units.length };
  },

  generateInventoryUnits: async (inventoryId: string, count: number): Promise<{ success: boolean; units?: InventoryUnit[]; error?: string }> => {
    if (count <= 0) return { success: false, error: 'Count must be greater than 0' };

    const { data: item, error: itemError } = await supabase.from('inventory').select('*').eq('id', inventoryId).single();
    if (itemError || !item) return { success: false, error: 'Inventory item not found' };

    const existing = await storageService.getInventoryUnits(inventoryId);
    const startSeq = existing.length + 1;
    const rows = [];
    const usedBarcodes = new Set(existing.map(u => u.barcode));

    for (let i = 0; i < count; i++) {
      let barcode = generateBarcodeValue(startSeq + i);
      let attempts = 0;
      while (usedBarcodes.has(barcode) && attempts < 10) {
        barcode = generateBarcodeValue(startSeq + i + attempts);
        attempts++;
      }
      usedBarcodes.add(barcode);
      rows.push({
        id: uuidv4(),
        inventory_id: inventoryId,
        store_id: item.store_id,
        barcode,
        status: 'available',
      });
    }

    const { data, error } = await supabase.from('inventory_units').insert(rows).select('*');
    if (error) {
      console.error('Error generating inventory units:', error.message);
      return { success: false, error: error.message };
    }

    await storageService.syncStockFromUnits(inventoryId);
    return { success: true, units: (data || []).map(mapInventoryUnit) };
  },

  lookupUnitByBarcode: async (barcode: string): Promise<{ unit: InventoryUnit; item: InventoryItem } | null> => {
    const trimmed = barcode.trim().toUpperCase();
    if (!trimmed) return null;

    const { data: unitRow, error } = await supabase.from('inventory_units').select('*').eq('barcode', trimmed).maybeSingle();
    if (error || !unitRow) return null;

    const { data: itemRow, error: itemError } = await supabase.from('inventory').select('*').eq('id', unitRow.inventory_id).single();
    if (itemError || !itemRow) return null;

    const item: InventoryItem = {
      id: itemRow.id,
      storeId: itemRow.store_id,
      name: itemRow.name,
      cost: Number(itemRow.cost),
      price: Number(itemRow.price),
      stock: Number(itemRow.stock),
      category: itemRow.category || '',
      isHidden: itemRow.is_hidden,
    };

    return { unit: mapInventoryUnit(unitRow), item };
  },

  getAvailableUnits: async (inventoryId: string, limit: number, excludeIds: string[] = []): Promise<InventoryUnit[]> => {
    const { data, error } = await supabase
      .from('inventory_units')
      .select('*')
      .eq('inventory_id', inventoryId)
      .eq('status', 'available')
      .order('created_at', { ascending: true })
      .limit(limit + excludeIds.length);

    if (error || !data) return [];
    return data.map(mapInventoryUnit).filter(u => !excludeIds.includes(u.id)).slice(0, limit);
  },

  markUnitsSold: async (unitIds: string[], transactionId: string): Promise<void> => {
    if (unitIds.length === 0) return;
    const soldAt = new Date().toISOString();
    const { error } = await supabase
      .from('inventory_units')
      .update({ status: 'sold', transaction_id: transactionId, sold_at: soldAt })
      .in('id', unitIds)
      .eq('status', 'available');
    if (error) throw new Error(error.message);
  },

  markUnitsAvailable: async (unitIds: string[]): Promise<void> => {
    if (unitIds.length === 0) return;
    const { error } = await supabase
      .from('inventory_units')
      .update({ status: 'available', transaction_id: null, sold_at: null })
      .in('id', unitIds);
    if (error) throw new Error(error.message);
  },

  deleteAvailableUnits: async (inventoryId: string, count: number): Promise<{ success: boolean; error?: string }> => {
    if (count <= 0) return { success: true };

    const available = await storageService.getInventoryUnits(inventoryId, 'available');
    if (available.length < count) {
      return { success: false, error: `Cannot remove ${count} units. Only ${available.length} available unit(s) exist.` };
    }

    const toDelete = available.slice(0, count).map(u => u.id);
    const { error } = await supabase.from('inventory_units').delete().in('id', toDelete);
    if (error) return { success: false, error: error.message };

    await storageService.syncStockFromUnits(inventoryId);
    return { success: true };
  },

  syncStockFromUnits: async (inventoryId: string): Promise<void> => {
    const { count, error: countError } = await supabase
      .from('inventory_units')
      .select('*', { count: 'exact', head: true })
      .eq('inventory_id', inventoryId)
      .eq('status', 'available');

    if (countError) {
      console.error('Error counting available units:', countError.message);
      return;
    }

    await supabase.from('inventory').update({ stock: count ?? 0 }).eq('id', inventoryId);
  },

  itemHasUnits: async (inventoryId: string): Promise<boolean> => {
    const { count, error } = await supabase
      .from('inventory_units')
      .select('*', { count: 'exact', head: true })
      .eq('inventory_id', inventoryId);
    if (error) return false;
    return (count ?? 0) > 0;
  },
  savePosTransaction: async (transaction: PosTransaction) => {
      console.log("💾 Saving POS Transaction to DB:", transaction);
      const dbTx = {
          id: transaction.id, store_id: transaction.storeId, date: transaction.date, timestamp: transaction.timestamp,
          items: transaction.items, total_amount: transaction.totalAmount, payment_amount: transaction.paymentAmount,
          cashier_name: transaction.cashierName, report_id: transaction.reportId || null, status: 'COMPLETED'
      };
      console.log("📤 Sending to Supabase:", dbTx);
      const { error } = await supabase.from('transactions').insert([dbTx]);
      if (error) {
          console.error("❌ Error saving transaction to Supabase:", error);
          console.error("Error details:", error.message, error.code, error.details);
          throw new Error(error.message || 'Failed to save transaction to database');
      }
      console.log("✅ Transaction saved successfully!");
  },
  fetchTransactions: async (): Promise<any[]> => {
      console.log("🔍 Attempting to fetch transactions...");
      
      // Use pagination to fetch ALL transactions (bypasses Supabase's 1000 row default limit)
      let allData: any[] = [];
      let from = 0;
      const batchSize = 1000;
      
      while (true) {
        const { data, error } = await supabase
          .from('transactions')
          .select('*')
          .range(from, from + batchSize - 1)
          .order('timestamp', { ascending: false });
        
        if (error) { 
          console.error("❌ Error fetching transactions:", error); 
          console.error("Error details:", error.message, error.code, error.details);
          break; 
        }
        
        if (!data || data.length === 0) break;
        
        allData = [...allData, ...data];
        console.log(`📦 Fetched transactions batch: ${from} to ${from + data.length - 1}, total so far: ${allData.length}`);
        
        if (data.length < batchSize) break; // Last batch
        from += batchSize;
      }
      
      console.log("✅ Successfully fetched all transactions:", allData.length);
      return allData.map((t: any) => ({
        id: t.id, storeId: t.store_id, date: t.date, timestamp: t.timestamp, items: t.items || [],
        totalAmount: Number(t.total_amount), paymentAmount: Number(t.payment_amount), cashierName: t.cashier_name,
        reportId: t.report_id, status: t.status || 'COMPLETED',
        // Audit/void metadata (may be null)
        voidedBy: t.voided_by || null,
        voidNote: t.void_note || null,
        voidedAt: t.voided_at || null
      }));
  },
  getPosTransactions: async (storeId: string, date: string): Promise<PosTransaction[]> => {
      // Fetch completed txs for the day, then keep only:
      // - never linked (report_id null), OR
      // - orphaned (report_id points to a deleted/missing report)
      // This recovers sales after a report was deleted without unlinking (e.g. Citymall).
      const { data, error } = await supabase.from('transactions')
        .select('*')
        .eq('store_id', storeId)
        .eq('date', date)
        .eq('status', 'COMPLETED');
      if (error) { console.error("Error fetching pending transactions:", error); return []; }

      const txs = data || [];
      const linkedReportIds = [...new Set(
        txs.map((t: any) => t.report_id).filter((id: string | null) => !!id)
      )] as string[];

      let existingReportIds = new Set<string>();
      if (linkedReportIds.length > 0) {
        const { data: reports, error: reportsError } = await supabase
          .from('reports')
          .select('id')
          .in('id', linkedReportIds);
        if (reportsError) {
          console.error("Error checking report existence for POS txs:", reportsError);
        } else {
          existingReportIds = new Set((reports || []).map((r: any) => r.id));
        }
      }

      const orphanIds = txs
        .filter((t: any) => t.report_id && !existingReportIds.has(t.report_id))
        .map((t: any) => t.id);

      // Heal orphans so saveReport (which links report_id IS NULL) can pick them up.
      if (orphanIds.length > 0) {
        const { error: healError } = await supabase
          .from('transactions')
          .update({ report_id: null })
          .in('id', orphanIds);
        if (healError) console.error("Error healing orphaned POS transactions:", healError);
      }

      return txs
        .filter((t: any) => !t.report_id || !existingReportIds.has(t.report_id))
        .map((t: any) => ({
          id: t.id, storeId: t.store_id, date: t.date, timestamp: t.timestamp, items: t.items,
          totalAmount: Number(t.total_amount), paymentAmount: Number(t.payment_amount), cashierName: t.cashier_name, reportId: null
        }));
  },
  markPosTransactionsAsReported: async (storeId: string, date: string, reportId: string) => {
      const { error } = await supabase.from('transactions')
        .update({ report_id: reportId })
        .eq('store_id', storeId)
        .eq('date', date)
        .is('report_id', null)
        .eq('status', 'COMPLETED');
      if (error) console.error("Error marking POS transactions as reported:", error);
  },
    voidTransaction: async (transactionId: string, voidedById?: string | null, note?: string | null, voidedByName?: string | null) => {
        const { data: tx, error: fetchError } = await supabase.from('transactions').select('*').eq('id', transactionId).single();
        if (fetchError || !tx) throw new Error("Transaction not found");
        if (tx.status === 'VOIDED') throw new Error("Transaction already voided");

        // Try to update with audit fields. If the DB schema doesn't have those columns
        // (common when schema differs), fall back to a minimal update so voiding still works.
        const basePayload: any = { status: 'VOIDED' };
        const auditPayload: any = { ...basePayload, voided_at: new Date().toISOString() };
        if (voidedById) auditPayload.voided_by = voidedById;
        if (note) auditPayload.void_note = note;

        // First attempt: update including audit columns
        let updateError: any = null;
        try {
          const res = await supabase.from('transactions').update(auditPayload).eq('id', transactionId);
          updateError = (res as any).error;
          if (updateError) throw updateError;
        } catch (err: any) {
          console.warn('voidTransaction: audit update failed, retrying minimal update', err?.message || err);
          // Retry with minimal payload (status only)
          const { error: minimalErr } = await supabase.from('transactions').update(basePayload).eq('id', transactionId);
          if (minimalErr) throw minimalErr;
        }

        // Restore inventory units and stock for each item in the transaction
        const items = tx.items as any[];
        for (const item of items) {
          if (item.unitIds?.length) {
            await storageService.markUnitsAvailable(item.unitIds);
            await storageService.syncStockFromUnits(item.id);
          } else {
            await storageService.updateInventoryStock(item.id, item.quantity);
          }
        }

        // Log the activity
        if (voidedById && voidedByName) {
          await storageService.logActivity(
            'Void Transaction', 
            `Voided transaction ${transactionId}. Reason: ${note || 'None'}`, 
            voidedById, 
            voidedByName
          );
        }
    },
  resetSystem: async (currentAdminId: string) => {
    await supabase.from('reports').delete().neq('id', '00000000-0000-0000-0000-000000000000'); 
    await supabase.from('inventory').delete().neq('id', '00000000-0000-0000-0000-000000000000');
    await supabase.from('transactions').delete().neq('id', '00000000-0000-0000-0000-000000000000');
    await supabase.from('users').delete().neq('id', currentAdminId).neq('username', 'admin');
    await supabase.from('stores').delete().neq('id', '00000000-0000-0000-0000-000000000000');
    localStorage.removeItem(KEYS.POS_TRANSACTIONS);
  },
  // Transaction Categories - stored in Supabase
  fetchTransactionCategories: async (): Promise<string[]> => {
    const { data, error } = await supabase
      .from('transaction_categories')
      .select('name')
      .order('name');
    
    if (error) {
      console.error('Error fetching transaction categories:', error);
      // Fallback to defaults if offline or error
      return ['Printing Services', 'Repair Services', 'Accessories', 'Coffee', 'Wallet', 'Other'];
    }
    
    return data.map(d => d.name);
  },

  addTransactionCategory: async (category: string): Promise<string[]> => {
    const trimmed = category.trim();
    if (!trimmed) return storageService.fetchTransactionCategories();

    const { error } = await supabase
      .from('transaction_categories')
      .insert([{ name: trimmed }]);
      
    if (error) {
        // Ignore duplicate errors
        if (error.code !== '23505') {
            console.error('Error adding transaction category:', error);
        }
    }
    
    return storageService.fetchTransactionCategories();
  },

  removeTransactionCategory: async (category: string): Promise<string[]> => {
    const { error } = await supabase
      .from('transaction_categories')
      .delete()
      .eq('name', category);

    if (error) {
      console.error('Error removing transaction category:', error);
    }

    return storageService.fetchTransactionCategories();
  },

  // Deprecated sync method for backward compatibility during migration
  getTransactionCategories: (): string[] => {
     return ['Printing Services', 'Repair Services', 'Accessories', 'Coffee', 'Wallet', 'Other'];
  },

  // Expense Categories
  getExpenseCategories: (): string[] => {
    const cats = localStorage.getItem(KEYS.EXPENSE_CATEGORIES);
    return cats ? JSON.parse(cats) : ['Payroll', 'Rent', 'Utilities', 'Maintenance', 'Supplies', 'Other'];
  },
  addExpenseCategory: (category: string): string[] => {
    const cats = storageService.getExpenseCategories();
    const trimmed = category.trim();
    if (trimmed && !cats.includes(trimmed)) {
      cats.push(trimmed);
      localStorage.setItem(KEYS.EXPENSE_CATEGORIES, JSON.stringify(cats));
    }
    return cats;
  },
  removeExpenseCategory: (category: string): string[] => {
    let cats = storageService.getExpenseCategories();
    cats = cats.filter(c => c !== category);
    localStorage.setItem(KEYS.EXPENSE_CATEGORIES, JSON.stringify(cats));
    return cats;
  },
  
  // General Expenses
  fetchGeneralExpenses: async (): Promise<GeneralExpense[]> => {
    const { data, error } = await fetchAllRows('general_expenses');
    if (error) { console.error('Error fetching general expenses:', error); return []; }
    // Normalize date to YYYY-MM-DD (strip any time/timezone) so client-side date parsing
    // doesn't produce off-by-one days due to timezone conversions
    return (data || []).map((e: any) => {
      let rawDate = e.date;
      try {
        if (rawDate && typeof rawDate === 'string' && rawDate.includes('T')) {
          rawDate = rawDate.split('T')[0];
        }
      } catch (_) {
        rawDate = e.date;
      }

      return {
        id: e.id,
        storeId: e.store_id,
        date: rawDate,
        category: e.category,
        amount: Number(e.amount),
        description: e.description,
        recordedBy: e.recorded_by
      } as GeneralExpense;
    });
  },
  addGeneralExpense: async (expense: GeneralExpense) => {
    const dbExpense = {
      id: expense.id,
      store_id: expense.storeId,
      date: expense.date,
      category: expense.category,
      amount: expense.amount,
      description: expense.description,
      recorded_by: expense.recordedBy
    };
    const { error } = await supabase.from('general_expenses').insert([dbExpense]);
    if (error) throw error;
  },
  updateGeneralExpense: async (expense: GeneralExpense) => {
    const dbExpense = {
      store_id: expense.storeId,
      date: expense.date,
      category: expense.category,
      amount: expense.amount,
      description: expense.description,
      recorded_by: expense.recordedBy
    };
    const { error } = await supabase.from('general_expenses').update(dbExpense).eq('id', expense.id);
    if (error) throw error;
  },
  deleteGeneralExpense: async (id: string) => {
    const { error } = await supabase.from('general_expenses').delete().eq('id', id);
    if (error) throw error;
  },

  // Activity Logs
  logActivity: async (action: string, details: string, userId: string, userName: string, timestamp?: number) => {
    try {
      const ts = timestamp || Date.now();
      // Try Supabase first
      const { error } = await supabase.from('activity_logs').insert([{
        user_id: userId,
        user_name: userName,
        action,
        details,
        timestamp: ts
      }]);
      
      if (error) {
        // Fallback to local storage if table doesn't exist or connection fails
        console.warn('Logging to local storage due to error:', error);
        const logs = JSON.parse(localStorage.getItem('cfs_activity_logs') || '[]');
        logs.unshift({
          id: 'log_' + ts,
          userId,
          userName,
          action,
          details,
          timestamp: ts
        });
        localStorage.setItem('cfs_activity_logs', JSON.stringify(logs.slice(0, 1000)));
      }
    } catch (e) {
      console.error('Failed to log activity', e);
    }
  },

  fetchActivityLogs: async (startDate?: string, endDate?: string): Promise<ActivityLog[]> => {
    try {
      let query = supabase.from('activity_logs').select('*').order('timestamp', { ascending: false });

      if (startDate) {
          const startTs = new Date(startDate).getTime();
          // Reset time to start of day just in case
          const d = new Date(startDate); d.setHours(0,0,0,0);
          query = query.gte('timestamp', d.getTime());
      }
      if (endDate) {
          // End of the day for endDate
          const d = new Date(endDate); d.setHours(23, 59, 59, 999);
          query = query.lte('timestamp', d.getTime());
      }

      // If specific dates are requested, allow more results, otherwise limit to recent
      const limit = (startDate || endDate) ? 2000 : 500;
      query = query.limit(limit);

      const { data, error } = await query;

      if (error || !data) {
         // Fallback to local storage (basic filtering)
         let logs = JSON.parse(localStorage.getItem('cfs_activity_logs') || '[]');
         if (startDate) {
             const startTs = new Date(startDate).setHours(0,0,0,0);
             logs = logs.filter((l: any) => l.timestamp >= startTs);
         }
         if (endDate) {
             const endTs = new Date(endDate).setHours(23,59,59,999);
             logs = logs.filter((l: any) => l.timestamp <= endTs);
         }
         return logs.slice(0, limit);
      }
      return data.map((l: any) => ({
        id: l.id,
        userId: l.user_id,
        userName: l.user_name,
        action: l.action,
        details: l.details,
        timestamp: l.timestamp
      }));
    } catch (e) {
      const logs = JSON.parse(localStorage.getItem('cfs_activity_logs') || '[]');
      return logs;
    }
  },

  syncVoidLogs: async () => {
      try {
          // 1. Fetch voided transactions
          const { data: voidedTxs, error } = await supabase.from('transactions')
              .select('*')
              .eq('status', 'VOIDED');
          
          if(error || !voidedTxs || voidedTxs.length === 0) return;

          // 2. Fetch existing logs that are void transactions
          const { data: existingLogs } = await supabase.from('activity_logs')
              .select('details')
              .eq('action', 'Void Transaction');
          
          const existingDetails = new Set((existingLogs || []).map(l => l.details));

          // 3. Identify missing
          const users = await storageService.fetchUsers();
          const userMap = new Map(users.map(u => [u.id, u.name || u.username]));

          let syncedCount = 0;
          for (const tx of voidedTxs) {
              const detail = `Voided transaction ${tx.id}. Reason: ${tx.void_note || 'None'}`;
              if (!existingDetails.has(detail)) {
                  // Create log
                  const userId = tx.voided_by || 'unknown';
                  const userName = userMap.get(userId) || 'Unknown';
                  // Use tx.voided_at for timestamp if available, else tx.timestamp + buffer (to appear after creation)
                  // Note: voided_at might be string, tx.timestamp is number
                  let ts = Date.now();
                  if (tx.voided_at) {
                      ts = new Date(tx.voided_at).getTime();
                  } else if (tx.timestamp) {
                      ts = tx.timestamp + 1; // Fallback
                  }
                  
                  await storageService.logActivity('Void Transaction', detail, userId, userName, ts);
                  syncedCount++;
              }
          }
          if (syncedCount > 0) console.log(`Synced ${syncedCount} missing void logs.`);
      } catch (e) {
          console.error("Error syncing void logs:", e);
      }
  },
};