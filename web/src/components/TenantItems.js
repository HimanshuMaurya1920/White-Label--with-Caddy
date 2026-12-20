'use client';

import { useEffect, useRef, useState } from 'react';

const ALLOWED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

async function uploadImageToLocalApi(baseUrl, file) {
  const cleanBase = (baseUrl || '').replace(/\/+$/, '');
  if (!cleanBase) {
    throw new Error('Tenant API URL is not configured');
  }
  const res = await fetch(`${cleanBase}/api/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': file.type },
    body: file,
  });
  if (!res.ok) {
    let msg = '';
    try {
      const body = await res.json();
      msg = body?.error || '';
    } catch {
      // ignore non-JSON body
    }
    throw new Error(msg || `Image upload failed (${res.status})`);
  }
  const data = await res.json();
  return data.imageKey;
}

async function apiFetch(baseUrl, path, options = {}) {
  const cleanBase = (baseUrl || '').replace(/\/+$/, '');
  if (!cleanBase) {
    throw new Error('Tenant API URL is not configured');
  }
  const res = await fetch(`${cleanBase}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...options.headers },
  });
  if (!res.ok) {
    let msg = '';
    try {
      const body = await res.json();
      msg = body?.error || '';
    } catch {
      // ignore non-JSON body
    }
    throw new Error(msg || `API request failed (${res.status})`);
  }
  return res.status === 204 ? null : res.json();
}

export default function TenantItems({ tenant, initialItems, initialError }) {
  const [items, setItems] = useState(initialItems);
  const [error, setError] = useState(initialError);

  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [imageFile, setImageFile] = useState(null);
  const [imagePreview, setImagePreview] = useState('');
  const fileRef = useRef(null);

  const [creating, setCreating] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const [editingId, setEditingId] = useState(null);
  const [editName, setEditName] = useState('');
  const [editValue, setEditValue] = useState('');
  const [editImageFile, setEditImageFile] = useState(null);
  const [editImagePreview, setEditImagePreview] = useState('');
  const [removeExistingImage, setRemoveExistingImage] = useState(false);
  const [busyId, setBusyId] = useState(null);

  useEffect(() => {
    if (!imageFile) {
      setImagePreview('');
      return;
    }
    const url = URL.createObjectURL(imageFile);
    setImagePreview(url);
    return () => URL.revokeObjectURL(url);
  }, [imageFile]);

  useEffect(() => {
    if (!editImageFile) {
      setEditImagePreview('');
      return;
    }
    const url = URL.createObjectURL(editImageFile);
    setEditImagePreview(url);
    return () => URL.revokeObjectURL(url);
  }, [editImageFile]);

  const validateFile = (file) => {
    if (!file) return '';
    if (!ALLOWED_TYPES.has(file.type)) {
      return 'Only JPEG, PNG, WebP, and GIF images are allowed';
    }
    if (file.size <= 0 || file.size > MAX_IMAGE_BYTES) {
      return 'Image must be 5 MB or smaller';
    }
    return '';
  };

  const refreshItems = async () => {
    setRefreshing(true);
    setError('');
    try {
      const data = await apiFetch(tenant.apiUrl, '/api/items');
      setItems(Array.isArray(data) ? data : []);
    } catch (err) {
      setError(err.message || 'Failed to refresh items');
    } finally {
      setRefreshing(false);
    }
  };

  const handleCreate = async (e) => {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('Name is required');
      return;
    }

    setCreating(true);
    setError('');
    try {
      const imageKey = imageFile ? await uploadImageToLocalApi(tenant.apiUrl, imageFile) : '';
      const created = await apiFetch(tenant.apiUrl, '/api/items', {
        method: 'POST',
        body: JSON.stringify({ name: trimmedName, value: value.trim(), imageKey }),
      });
      setItems((prev) => [created, ...prev]);
      setName('');
      setValue('');
      setImageFile(null);
      if (fileRef.current) fileRef.current.value = '';
    } catch (err) {
      setError(err.message || 'Failed to create item');
    } finally {
      setCreating(false);
    }
  };

  const startEdit = (item) => {
    setEditingId(item._id);
    setEditName(item.name || '');
    setEditValue(item.value || '');
    setEditImageFile(null);
    setRemoveExistingImage(false);
    setError('');
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditName('');
    setEditValue('');
    setEditImageFile(null);
    setRemoveExistingImage(false);
  };

  const handleUpdate = async (id) => {
    const trimmedName = editName.trim();
    if (!trimmedName) {
      setError('Name is required');
      return;
    }
    setBusyId(id);
    setError('');
    try {
      const payload = { name: trimmedName, value: editValue.trim() };
      if (editImageFile) {
        payload.imageKey = await uploadImageToLocalApi(tenant.apiUrl, editImageFile);
      } else if (removeExistingImage) {
        payload.imageKey = '';
      }
      const updated = await apiFetch(tenant.apiUrl, `/api/items/${id}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      setItems((prev) => prev.map((it) => (it._id === id ? updated : it)));
      cancelEdit();
    } catch (err) {
      setError(err.message || 'Failed to update item');
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (id) => {
    setBusyId(id);
    setError('');
    try {
      await apiFetch(tenant.apiUrl, `/api/items/${id}`, { method: 'DELETE' });
      setItems((prev) => prev.filter((it) => it._id !== id));
      if (editingId === id) cancelEdit();
    } catch (err) {
      setError(err.message || 'Failed to delete item');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div style={{ '--brand': tenant.color || '#1e3a8a' }}>
      <header className="topbar">
        <div className="topbar-inner">
          <div>
            <h1 className="brand-title">{tenant.name}</h1>
            <p className="brand-sub">
              Host: {tenant.host || 'unknown'} &middot; API: {tenant.apiUrl || 'not configured'}
            </p>
          </div>
          <span className="tenant-pill">tenant: {tenant.slug}</span>
        </div>
      </header>

      <main className="container">
        {error ? <div className="alert-error">{error}</div> : null}

        <section className="card">
          <form onSubmit={handleCreate}>
            <div className="form-grid">
              <div className="field">
                <label htmlFor="wl-name">Name *</label>
                <input
                  id="wl-name"
                  className="input"
                  type="text"
                  maxLength={120}
                  placeholder="e.g. Coffee Beans"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  disabled={creating}
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="wl-value">Value</label>
                <input
                  id="wl-value"
                  className="input"
                  type="text"
                  maxLength={500}
                  placeholder="e.g. Roasted 250g"
                  value={value}
                  onChange={(e) => setValue(e.target.value)}
                  disabled={creating}
                />
              </div>
              <button className="btn btn-primary" type="submit" disabled={creating}>
                {creating ? 'Adding...' : 'Add Item'}
              </button>
            </div>

            <div className="file-row">
              <label htmlFor="wl-image">Image (optional, local disk storage, max 5 MB):</label>
              <input
                ref={fileRef}
                id="wl-image"
                type="file"
                accept="image/jpeg,image/png,image/webp,image/gif"
                disabled={creating}
                onChange={(e) => {
                  const file = e.target.files?.[0] || null;
                  const msg = validateFile(file);
                  if (msg) {
                    setError(msg);
                    e.target.value = '';
                    setImageFile(null);
                    return;
                  }
                  setError('');
                  setImageFile(file);
                }}
              />
              {imagePreview ? <img className="thumb" src={imagePreview} alt="Preview" /> : null}
            </div>
          </form>
        </section>

        <section className="card">
          <div className="list-header">
            <h2 className="list-title">Items ({items.length})</h2>
            <button
              className="btn btn-secondary btn-sm"
              type="button"
              onClick={refreshItems}
              disabled={refreshing}
            >
              {refreshing ? 'Refreshing...' : 'Refresh'}
            </button>
          </div>

          {items.length === 0 ? (
            <div className="empty">No items for {tenant.name} yet.</div>
          ) : (
            <div className="item-list">
              {items.map((item) => {
                const isEditing = editingId === item._id;
                const isBusy = busyId === item._id;
                return (
                  <div className="item-row" key={item._id}>
                    {isEditing ? (
                      <div className="edit-stack">
                        <div className="edit-grid">
                          <input
                            className="input"
                            value={editName}
                            onChange={(e) => setEditName(e.target.value)}
                            disabled={isBusy}
                          />
                          <input
                            className="input"
                            value={editValue}
                            onChange={(e) => setEditValue(e.target.value)}
                            disabled={isBusy}
                          />
                          <div className="item-actions">
                            <button
                              className="btn btn-primary btn-sm"
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleUpdate(item._id)}
                            >
                              Save
                            </button>
                            <button
                              className="btn btn-secondary btn-sm"
                              type="button"
                              disabled={isBusy}
                              onClick={cancelEdit}
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                        <div className="file-row">
                          {editImagePreview || (!removeExistingImage && item.imageUrl) ? (
                            <img
                              className="thumb"
                              src={editImagePreview || item.imageUrl}
                              alt={item.name}
                            />
                          ) : null}
                          <input
                            type="file"
                            accept="image/jpeg,image/png,image/webp,image/gif"
                            disabled={isBusy}
                            onChange={(e) => {
                              const file = e.target.files?.[0] || null;
                              const msg = validateFile(file);
                              if (msg) {
                                setError(msg);
                                e.target.value = '';
                                setEditImageFile(null);
                                return;
                              }
                              setError('');
                              setEditImageFile(file);
                              if (file) setRemoveExistingImage(false);
                            }}
                          />
                          {item.imageUrl || editImageFile ? (
                            <button
                              className="btn btn-secondary btn-sm"
                              type="button"
                              disabled={isBusy}
                              onClick={() => {
                                if (editImageFile) {
                                  setEditImageFile(null);
                                } else {
                                  setRemoveExistingImage((prev) => !prev);
                                }
                              }}
                            >
                              {editImageFile
                                ? 'Undo file'
                                : removeExistingImage
                                  ? 'Keep image'
                                  : 'Remove image'}
                            </button>
                          ) : null}
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="item-main">
                          {item.imageUrl ? (
                            <img className="thumb" src={item.imageUrl} alt={item.name} />
                          ) : null}
                          <div>
                            <div className="item-name">{item.name}</div>
                            {item.value ? <div className="item-value">{item.value}</div> : null}
                            <div className="item-meta">
                              Updated: {new Date(item.updatedAt || item.createdAt).toLocaleString()}
                            </div>
                          </div>
                        </div>
                        <div className="item-actions">
                          <button
                            className="btn btn-secondary btn-sm"
                            type="button"
                            disabled={isBusy}
                            onClick={() => startEdit(item)}
                          >
                            Edit
                          </button>
                          <button
                            className="btn btn-danger btn-sm"
                            type="button"
                            disabled={isBusy}
                            onClick={() => handleDelete(item._id)}
                          >
                            Delete
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
