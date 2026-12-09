const environment = require('./environment');
App({
  onLaunch() {
    if (environment && wx.cloud) wx.cloud.init({ env: environment });
  }
});