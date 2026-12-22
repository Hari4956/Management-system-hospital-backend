/**
 * Hospital details for printed invoices, taken from Settings → Hospital Profile.
 * Missing fields come back as empty strings (never placeholder values).
 */
const getHospitalProfile = async () => {
  // Lazy require avoids a load-order cycle between controllers.
  const { loadSections } = require('../controllers/settingsController');
  let h = {};
  try {
    const sections = await loadSections();
    h = sections.hospital || {};
  } catch (err) {
    console.warn('[HospitalProfile] Could not load settings:', err.message);
  }
  return {
    name: h.hospitalName || '',
    address: h.address || '',
    phone: h.phone || '',
    email: h.email || '',
    website: h.website || '',
    gst: h.gstNumber || '',
    dlNo: h.drugLicenseNumber || '',
    registrationNumber: h.registrationNumber || '',
    logo: h.logo || '',
  };
};

module.exports = getHospitalProfile;
