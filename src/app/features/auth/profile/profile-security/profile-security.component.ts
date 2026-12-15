import { Component, inject } from '@angular/core';
import { I18nService, TranslatePipe } from 'taxon-shared';
import { CommonModule } from '@angular/common';
import { FormBuilder, FormGroup, ReactiveFormsModule, ValidationErrors, Validators } from '@angular/forms';
import { AuthService } from '../../../../core/auth/auth.service';
import { PASSWORD_PATTERN } from '../../../../core/auth/password-rules';

function passwordsMatchValidator(group: FormGroup): ValidationErrors | null {
  const newpassword = group.get('newpassword')?.value;
  const confirm = group.get('confirmNewPassword')?.value;
  return newpassword === confirm ? null : { passwordsMismatch: true };
}

@Component({
  selector: 'app-profile-security',
  standalone: true,
  imports: [CommonModule, ReactiveFormsModule, TranslatePipe],
  templateUrl: './profile-security.component.html',
  styleUrls: ['./profile-security.component.scss']
})
export class ProfileSecurityComponent {
  readonly i18n = inject(I18nService);
  form: FormGroup;
  submitting = false;
  successMessage: string | null = null;
  errorMessage: string | null = null;
  showOldPassword = false;
  showNewPassword = false;
  showConfirmPassword = false;

  constructor(private auth: AuthService, private fb: FormBuilder) {
    this.form = this.fb.group(
      {
        oldpassword: ['', [Validators.required]],
        newpassword: ['', [Validators.required, Validators.pattern(PASSWORD_PATTERN)]],
        confirmNewPassword: ['', [Validators.required]],
      },
      { validators: passwordsMatchValidator }
    );
    // Un error del intento anterior no debe quedarse junto al nuevo.
    this.form.valueChanges.subscribe(() => { this.errorMessage = null; this.successMessage = null; });
  }

  submit(): void {
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }

    const user = this.auth.currentUser;
    if (!user) return;

    this.submitting = true;
    this.successMessage = null;
    this.errorMessage = null;

    const { oldpassword, newpassword } = this.form.getRawValue();

    this.auth.changePassword({ email: user.email, oldpassword: oldpassword!, newpassword: newpassword! }).subscribe({
      next: () => {
        this.submitting = false;
        this.form.reset(); // antes del mensaje: reset dispara valueChanges, que lo borraría
        this.successMessage = this.i18n.t('sec.saved');
      },
      error: (msg) => {
        this.submitting = false;
        // auth_backend responde "Error en la contraseña de recuperación" cuando la
        // contraseña actual no coincide: se traduce a algo que el usuario entienda.
        const raw = typeof msg === 'string' ? msg : '';
        this.errorMessage = /recuperaci/i.test(raw) ? this.i18n.t('sec.wrongCurrent') : (raw || this.i18n.t('sec.error'));
      },
    });
  }
}
